import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSession, agentSessionLater, agentSource, linearRunner, replied, said } from '../../../tests/helpers/agent-session.js';
import type { AgentSpec } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { selectForget } from '../src/agents/copies.js';
import type { ForgetSelection } from '../src/agents/copies.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { ingestSession } from '../src/agents/ingest.js';
import type { IngestResult } from '../src/agents/ingest.js';
import { MAX_FORGET_DEPTH } from '../src/agents/subagents.js';
import { forgetSessions, planForget } from '../src/forget.js';
import type { ForgetStep } from '../src/forget.js';
import { storePath } from '../src/guards.js';
import { createIndexer } from '../src/index/writer.js';
import { checkActiveProject } from '../src/project.js';
import { rerunRedaction } from '../src/redact/rerun.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { readSideFile } from '../src/store/agent-file.js';
import { appendHeld } from '../src/store/held.js';
import * as headers from '../src/store/headers.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { appendTombstone, readTombstones } from '../src/store/tombstones.js';

let p: ProjectRef;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(p.root, { recursive: true });
});

const idOf = (nativeId: string): SessionId => unwrap(sessionIdFor('reader', 'codex' as never, nativeId));
// A subagent has no message of a person, so its prompt has the mark `no`.
const spec = (nativeId: string, parent?: string, over: Partial<AgentSpec> = {}): AgentSpec => ({
  agent: 'codex', nativeId, rows: [said(`task of the ${nativeId} session`, { mark: 'no' })],
  ...(parent === undefined ? {} : { parent }), ...over,
});
const store = (nativeId: string, parent?: string, over: Partial<AgentSpec> = {}): Promise<IngestResult> =>
  agentSession(p, spec(nativeId, parent, over), { indexer: createIndexer() });

function plan(...names: string[]): Extract<ForgetSelection, { kind: 'plan' }> {
  const selected = unwrap(planForget(p, names));
  if (selected.kind !== 'plan') throw new Error('the name fits two sessions');
  return selected;
}
const forget = (...names: string[]): void => void unwrap(forgetSessions(p, plan(...names).sessions));
const hasRecord = (nativeId: string): boolean => findHeader(p, idOf(nativeId)).ok;
const records = (...nativeIds: string[]): boolean[] => nativeIds.map(hasRecord);
const tombstoned = (): SessionId[] => unwrap(readTombstones(p)).map(line => line.session_id);
const sideAt = (nativeId: string): string =>
  storePath(p, unwrap(pathsForHeader(unwrap(findHeader(p, idOf(nativeId))))).side);
const loseSide = (nativeId: string): void => rmSync(sideAt(nativeId));

function side(nativeId: string): SideFile {
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, idOf(nativeId)))));
  const record = unwrap(readSideFile(p, paths));
  if (record.state !== 'known') throw new Error('the side file is not known');
  return record.side;
}

/** The count of files of the project that hold the text, the index included. */
const filesWith = (text: string): number => readdirSync(p.root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(text)).length;

describe('the parent of a subagent session', () => {
  it('is stored in its side file as the session id of the parent', async () => {
    await store('lead');
    await store('helper', 'lead');

    expect([side('lead').parent, side('helper').parent]).toEqual([null, idOf('lead')]);
  });

  it('is null for a session that names itself', async () => {
    await store('lead', 'lead');

    expect(side('lead').parent).toBeNull();
  });

  it('stays after a later batch, a read from the start, a rerun and a repair', async () => {
    const rows = [said('task of the helper session', { mark: 'no' })];
    await store('helper', 'lead');
    const more = [...rows, replied('first answer')];
    // A later read that gives no parent keeps the stored one.
    await store('helper', undefined, { rows: more });
    const later = side('helper').parent;

    const source = agentSource(p.root, spec('helper', 'lead', { rows: [...more, replied('second answer')] }));
    const fromStart = unwrap(await ingestSession(p, { ...source, reader: '2' }, { runner: linearRunner }));
    const reread = side('helper').parent;

    writeFileSync(sideAt('helper'), `${JSON.stringify({ ...side('helper'), tools: '0' })}\n`);
    const engine: ThreadRunner = { ...linearRunner, spent: () => false };
    unwrap(await rerunRedaction(p, { makeRunner: () => engine }));
    unwrap(repairAtStart(p));

    expect([later, fromStart.fromStart, reread, side('helper').tools !== '0', side('helper').parent])
      .toEqual([idOf('lead'), true, idOf('lead'), true, idOf('lead')]);
  });
});

/** `lead` starts `one` and `three`, and `one` starts `two`. */
async function family(): Promise<void> {
  await store('lead');
  await store('one', 'lead');
  await store('two', 'one');
  await store('three', 'lead');
}

describe('forget of a session with subagents', () => {
  it('deletes each session below it, the deepest first and the named one last', async () => {
    await family();

    expect(plan('lead')).toMatchObject({
      sessions: [idOf('two'), idOf('one'), idOf('three'), idOf('lead')],
      subagents: [idOf('two'), idOf('one'), idOf('three')], left: [], parents: [], unplaced: [],
    });
    forget('lead');
    expect(records('lead', 'one', 'two', 'three')).toEqual([false, false, false, false]);
  });

  it('gives the same plan for each order in which the file system lists the sessions', async () => {
    await family();
    const listed = unwrap(headers.scanAllHeaders(p));
    const scan = vi.spyOn(headers, 'scanAllHeaders');

    const plans = [listed, listed.toReversed()].map(order => {
      scan.mockReturnValue(ok(order));
      return [plan('lead'), unwrap(selectForget(p, ['lead'], 3))];
    });

    expect(scan).toHaveBeenCalledTimes(4);
    expect(plans[1]).toEqual(plans[0]);
  });

  it('never deletes the parent or a sibling, and names the parent that stays', async () => {
    await family();

    expect(plan('one')).toMatchObject({
      sessions: [idOf('two'), idOf('one')], subagents: [idOf('two')], parents: [idOf('lead')],
    });
    forget('one');
    expect(records('lead', 'one', 'two', 'three')).toEqual([true, false, false, true]);
    // The parent goes on as before.
    const later = await store('lead', undefined, { rows: [said('task of the lead session', { mark: 'no' }), replied('done')] });
    expect([later.outcome, later.added]).toEqual(['done', 1]);
  });

  it('names each stored parent one time', async () => {
    await family();

    expect(plan('one', 'three').parents).toEqual([idOf('lead')]);
  });

  it('deletes only itself for a subagent with no sessions below it', async () => {
    await family();

    expect(plan('three')).toMatchObject({ sessions: [idOf('three')], subagents: [] });
  });

  it('takes the sessions below a certain copy that it deletes', async () => {
    const turns = [said('move the deploy script to the tools folder', { imported: true })];
    await store('copy', undefined, { rows: turns, copyOf: { agent: 'codex', nativeId: 'origin' } });
    await store('under-copy', 'copy');
    await store('origin', undefined, { rows: [said('move the deploy script to the tools folder')] });

    expect(plan('origin')).toMatchObject({
      sessions: [idOf('under-copy'), idOf('origin'), idOf('copy')], subagents: [idOf('under-copy')], kept: [],
    });
  });

  it('takes no sibling and no parent through the fork link of a subagent', async () => {
    const forked = { copyOf: { agent: 'codex', nativeId: 'lead' } };
    const inherited = [said('move the deploy script to the tools folder', { imported: true })];
    // Read before the parent, so the forks hold the imported turns.
    await store('one', 'lead', { ...forked, rows: inherited });
    await store('three', 'lead', { ...forked, rows: inherited });
    await store('lead', undefined, { rows: [said('move the deploy script to the tools folder')] });

    expect(plan('one')).toMatchObject({ sessions: [idOf('one')], kept: [], parents: [idOf('lead')] });
    // With its parent, a fork that has its own turns goes too.
    await store('own', 'lead', { ...forked, rows: [said('a turn of its own for this fork', { mark: 'no' }), replied('ok')] });
    expect(plan('lead')).toMatchObject({ kept: [] });
    forget('lead');
    expect(records('lead', 'one', 'three', 'own')).toEqual([false, false, false, false]);
  });

  it('ends at a circle of parents', async () => {
    await store('one', 'two');
    await store('two', 'one');

    expect(plan('one').sessions.toSorted()).toEqual([idOf('one'), idOf('two')].toSorted());
    forget('one');
    expect(records('one', 'two')).toEqual([false, false]);
  });

  it('stops at the depth limit and names the highest session that stays', async () => {
    const names = Array.from({ length: MAX_FORGET_DEPTH + 3 }, (_, depth) => `level-${depth}`);
    for (const [depth, name] of names.entries()) await store(name, names[depth - 1]);
    const highest = names[MAX_FORGET_DEPTH + 1] as string;

    const first = plan(names[0] as string);
    expect([MAX_FORGET_DEPTH, first.sessions.length, first.left])
      .toEqual([16, 17, [{ sessionId: idOf(highest), below: 1 }]]);

    forget(names[0] as string);
    expect(records(...names).filter(Boolean)).toHaveLength(2);
    // A second run still names it, although its parent has no record now.
    expect(plan(idOf(names[0] as string)).left).toEqual([{ sessionId: idOf(highest), below: 1 }]);
    expect(plan(highest).sessions).toHaveLength(2);
  });

  it('never plans more sessions than the count limit, and names each highest one that stays', async () => {
    await family();
    await store('four', 'three');

    const selected = unwrap(selectForget(p, ['lead'], 3));
    if (selected.kind !== 'plan') throw new Error('the name fits two sessions');

    expect(selected.sessions).toEqual([idOf('one'), idOf('three'), idOf('lead')]);
    expect(selected.left.toSorted((a, b) => a.sessionId.localeCompare(b.sessionId))).toEqual([
      { sessionId: idOf('two'), below: 0 }, { sessionId: idOf('four'), below: 0 },
    ].toSorted((a, b) => a.sessionId.localeCompare(b.sessionId)));
  });

  it('walks on below a session that has a tombstone', async () => {
    await family();
    unwrap(appendTombstone(p, { sessionId: idOf('one'), reason: 'forget', deletedAt: '2026-12-29T09:00:00.000Z' }));

    expect(plan('lead').sessions).toEqual([idOf('two'), idOf('one'), idOf('three'), idOf('lead')]);
  });

  it('names the sessions of other agents whose side file it can not read', async () => {
    await family();
    loseSide('three');

    const selected = plan('lead');

    expect([selected.sessions, selected.unplaced])
      .toEqual([[idOf('two'), idOf('one'), idOf('lead')], [idOf('three')]]);
  });

  it('deletes all files of a subagent before a file of its parent', async () => {
    await store('lead');
    await store('one', 'lead');
    await store('two', 'one');
    const sides = ['lead', 'one', 'two'].map(sideAt);
    const present: boolean[][] = [];

    unwrap(forgetSessions(p, plan('lead').sessions, { onStep: step => {
      if (step === 'delete') present.push(sides.map(file => existsSync(file)));
    } }));

    expect(present).toEqual([[true, true, true], [true, true, false], [true, false, false]]);
  });

  const STEPS: readonly ForgetStep[] = [
    'sampled', 'built', 'tombstone', 'tombstone', 'tombstone', 'delete', 'delete', 'delete', 'rename', 'state', 'unlink',
  ];

  it.each(STEPS.map((step, at) => [at, step] as const))(
    'finishes in a second run after a stop at step %i, before %s', async (stopAt) => {
      const words = ['quokka', 'numbat', 'bilby'];
      await store('lead', undefined, { rows: [said(`task ${words[0]}`, { mark: 'no' })] });
      await store('one', 'lead', { rows: [said(`task ${words[1]}`, { mark: 'no' })] });
      await store('two', 'one', { rows: [said(`task ${words[2]}`, { mark: 'no' })] });
      const before = words.map(word => filesWith(word) > 0);
      const seen: ForgetStep[] = [];

      const stopped = forgetSessions(p, plan('lead').sessions, { onStep: step => {
        seen.push(step);
        if (seen.length === stopAt + 1) throw new Error('fixture crash');
      } });
      // The session id still names a session that has no record now.
      forget(idOf('lead'));

      expect([before, stopped.ok, seen]).toEqual([[true, true, true], false, STEPS.slice(0, stopAt + 1)]);
      expect([records('lead', 'one', 'two'), words.map(filesWith)]).toEqual([[false, false, false], [0, 0, 0]]);
    },
  );
});

const STAMP = '2026-12-29T09:00:00.000Z';
const forgetOnly = (nativeId: string): void => void unwrap(forgetSessions(p, [idOf(nativeId)]));

describe('a subagent that is read after its parent was forgotten', () => {
  it('is refused and gets its own tombstone', async () => {
    forgetOnly('lead');

    const result = await store('one', 'lead');

    expect([result.outcome, result.added, hasRecord('one')]).toEqual(['tombstoned', 0, false]);
    expect(unwrap(readTombstones(p)).map(line => [line.session_id, line.reason]))
      .toEqual([[idOf('lead'), 'forget'], [idOf('one'), 'forget']]);
  });

  it('is read when its parent was deleted for another reason', async () => {
    unwrap(appendTombstone(p, { sessionId: idOf('lead'), reason: 'retention', deletedAt: STAMP }));

    expect((await store('one', 'lead')).outcome).toBe('done');
  });

  it('is refused when the forget ends during the read', async () => {
    await store('lead');
    const source = agentSource(p.root, spec('one', 'lead'));

    // The forget runs when the rows are read, so after the ingest read the tombstones.
    const result = unwrap(await ingestSession(p, {
      ...source,
      open: offsets => {
        const read = unwrap(source.open(offsets));
        return ok({ ...read, next: () => {
          forgetOnly('lead');
          return read.next();
        } });
      },
    }, { runner: linearRunner }));

    expect([result.outcome, hasRecord('one'), tombstoned()]).toEqual(['tombstoned', false, [idOf('lead'), idOf('one')]]);
  });

  it('refuses the subagent of a refused subagent that was never stored', async () => {
    forgetOnly('lead');
    await store('one', 'lead');

    const result = await store('two', 'one');

    expect([result.outcome, hasRecord('two')]).toEqual(['tombstoned', false]);
  });

  it('is read when it is let in', async () => {
    forgetOnly('lead');
    unwrap(appendHeld(p, [{ v: 1, let_in: idOf('one') }]));

    const result = await store('one', 'lead');

    expect([result.outcome, hasRecord('one')]).toEqual(['done', true]);
    // It stays by the choice of the person, so a repeat of the forget does not name it below a session with no record.
    forgetOnly('other');
    expect(plan(idOf('other')).left).toEqual([]);
  });

  it('adds nothing to a stored session, which keeps its record and gets no tombstone', async () => {
    await store('lead');
    await store('one', 'lead');
    forgetOnly('lead');

    const result = await store('one', 'lead', { rows: [said('task of the one session', { mark: 'no' }), replied('more')] });

    expect([result.outcome, result.added, hasRecord('one'), tombstoned()]).toEqual(['tombstoned', 0, true, [idOf('lead')]]);
    expect(unwrap(findHeader(p, idOf('one'))).event_count).toBe(1);
  });
});

describe('a store that changes between the plan and the lock', () => {
  const turns = [said('move the deploy script to the tools folder'), said('then run it against the staging copy')];
  const origin = { agent: 'codex', nativeId: 'orig' };
  const imports = turns.map(row => ({ ...row, imported: true }) as typeof row);
  const copy = (): Promise<{ sessionId: SessionId; put: () => void }> =>
    agentSessionLater(p, { agent: 'pi', nativeId: 'copy', rows: imports, copyOf: origin });
  const subagent = (nativeId: string): Promise<{ sessionId: SessionId; put: () => void }> =>
    agentSessionLater(p, spec(nativeId, 'lead'));
  const forgetPlanned = (names: string[], seen: ReturnType<typeof plan>, onStep?: (step: ForgetStep) => void) =>
    forgetSessions(p, seen.sessions, { planned: { names, plan: seen }, ...(onStep === undefined ? {} : { onStep }) });

  it('deletes nothing when a copy was stored after the plan', async () => {
    // A copy that is read before its original holds the imported turns.
    const later = await copy();
    await store('orig', undefined, { rows: turns });
    const seen = plan('orig');
    later.put();

    const result = forgetPlanned(['orig'], seen);

    expect([result, tombstoned(), records('orig')]).toEqual([err('CONCURRENT_CHANGE'), [], [true]]);
    expect(plan('orig').sessions).toContain(later.sessionId);
  });

  it('finds under the lock a subagent session that was stored after the sample', async () => {
    await store('lead');
    const later = await subagent('one');
    const seen = plan('lead');
    const steps: ForgetStep[] = [];

    const result = forgetPlanned(['lead'], seen, step => {
      if (steps.push(step) === 2) later.put();
    });

    expect([result, steps, tombstoned()])
      .toEqual([err('CONCURRENT_CHANGE'), ['sampled', 'built', 'sampled'], []]);
    expect([records('lead', 'one'), plan('lead').subagents]).toEqual([[true, true], [later.sessionId]]);
  });

  it('forgets on the first try when the record moves and the plan stays', async () => {
    await store('lead');
    const other = await agentSessionLater(p, spec('other'));
    const seen = plan('lead');
    const steps: ForgetStep[] = [];

    const result = forgetPlanned(['lead'], seen, step => {
      if (steps.push(step) === 2) other.put();
    });

    expect([result.ok, steps.slice(0, 5), records('lead', 'other')])
      .toEqual([true, ['sampled', 'built', 'sampled', 'built', 'tombstone'], [false, true]]);
  });

  it('refuses a list of sessions that is not the list of the plan', async () => {
    await store('lead');
    await store('other');
    const seen = plan('lead');

    const result = forgetSessions(p, [...seen.sessions, idOf('other')], { planned: { names: ['lead'], plan: seen } });

    expect([result, records('lead', 'other')]).toEqual([err('CONCURRENT_CHANGE'), [true, true]]);
  });
});
