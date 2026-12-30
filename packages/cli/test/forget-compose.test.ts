import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ERROR_MESSAGES, err, ok } from '@internal/contract';
import type { ErrorCode, ForgetParticipant, ProjectRef, Result } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkActiveProject } from '../../archive/src/project.js';
import { MAX_FORGET_SESSIONS } from '../../archive/src/forget.js';
import { withMaintLockAsync } from '../../archive/src/lock.js';
import { findHeader } from '../../archive/src/store/headers.js';
import { pathsForHeader } from '../../archive/src/store/paths.js';
import { readTombstones } from '../../archive/src/store/tombstones.js';
import { agentSession, agentSessionLater, replied, said } from '../../../tests/helpers/agent-session.js';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { MATCH_BUDGET_MS, MAX_FORGET_IDS, MAX_FORGET_PLANS, SOURCE_NOTICE, runForget } from '../src/commands/forget.js';
import { registry } from '../src/registry.js';
import type { Registration } from '../src/registry.js';

const NEVER_SEEN = 'a1b2c3d4-0000-4000-8000-000000000001';
const archiveRegistration = (() => {
  const first = registry[0];
  if (first === undefined) throw new Error('The archive registration is missing');
  return first;
})();

let root: string;
let p: ProjectRef;
beforeEach(() => {
  root = initializedRoot(false);
  p = unwrap(checkActiveProject(root));
  captureIndexed(p, SESSION, [{ text: 'the quokka line' }, { text: 'second line' }]);
  captureIndexed(p, OTHER_SESSION, [{ text: 'an unrelated line' }]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const hasRecord = (id: string): boolean => findHeader(p, id).ok;
const refusal = (code: ErrorCode) => ({ exitCode: 1, stdout: [], stderr: [`${code}: ${ERROR_MESSAGES[code]}`] });

interface Script {
  readonly prepare?: () => Result<{ token: string }>;
  readonly complete?: () => Result<void>;
  readonly match?: (regex: RegExp, deadlineMs: number) => Result<{ hits: { itemId: string }[]; complete: boolean }>;
}

/** A participant of another package. Each call goes in the shared log with the state of the archive at that time. */
function participant(name: string, log: string[], script: Script = {}): Registration {
  const forget: ForgetParticipant = {
    prepare: (_p, ids) => {
      log.push(`prepare:${name}:${ids.join(',')}:record=${hasRecord(ids[0] ?? '')}`);
      return script.prepare?.() ?? ok({ token: `token-${name}` });
    },
    complete: (_p, token, outcome) => {
      log.push(`complete:${name}:${token}:ok=${outcome.ok}:record=${hasRecord(SESSION)}`);
      return script.complete?.() ?? ok(undefined);
    },
    match: (_p, regex, deadlineMs) => {
      log.push(`match:${name}:${regex.source}:${deadlineMs}`);
      return script.match?.(regex, deadlineMs) ?? ok({ hits: [], complete: true });
    },
  };
  return { ...archiveRegistration, name: name as Registration['name'], handlers: [], forget };
}

const run = (args: readonly string[], registrations: readonly Registration[] = []) =>
  runForget(args, { cwd: root, registry: [archiveRegistration, ...registrations] });

describe('forget', () => {
  it('prepares every participant, runs the archive forget, then completes each with the archive outcome', async () => {
    const log: string[] = [];
    const result = await run([SESSION], [participant('one', log), participant('two', log)]);
    expect(result).toEqual({ exitCode: 0, stdout: ['forgot 1 session', SOURCE_NOTICE], stderr: [] });
    expect(log).toEqual([
      `prepare:one:${SESSION}:record=true`, `prepare:two:${SESSION}:record=true`,
      'complete:one:token-one:ok=true:record=false', 'complete:two:token-two:ok=true:record=false',
    ]);
    expect(hasRecord(SESSION)).toBe(false);
    expect(hasRecord(OTHER_SESSION)).toBe(true);
    expect(unwrap(readTombstones(p)).map(tombstone => tombstone.session_id)).toEqual([SESSION]);
  });

  it('stops at a failed prepare: the archive forget does not run and no participant completes', async () => {
    const log: string[] = [];
    const busy = participant('two', log, { prepare: () => err('LOCK_BUSY') });
    const result = await run([SESSION], [participant('one', log), busy, participant('three', log)]);
    expect(result).toEqual(refusal('LOCK_BUSY'));
    expect(log).toEqual([`prepare:one:${SESSION}:record=true`, `prepare:two:${SESSION}:record=true`]);
    expect(hasRecord(SESSION)).toBe(true);
    expect(unwrap(readTombstones(p))).toEqual([]);
  });

  it('goes on after a prepare that has no data, and does not complete that participant', async () => {
    const log: string[] = [];
    const empty = participant('empty', log, { prepare: () => err('NOT_FOUND') });
    const result = await run([SESSION], [empty, participant('two', log)]);
    expect(result).toMatchObject({ exitCode: 0, stderr: [] });
    expect(log.filter(line => line.startsWith('complete'))).toEqual(['complete:two:token-two:ok=true:record=false']);
    expect(hasRecord(SESSION)).toBe(false);
  });

  it('completes every prepared participant with ok false after a failed archive forget, and reports the archive code', async () => {
    const log: string[] = [];
    const held = await withMaintLockAsync(p, async () => ok(await run([SESSION], [participant('one', log), participant('two', log)])));
    expect(unwrap(held)).toEqual(refusal('LOCK_BUSY'));
    expect(log.filter(line => line.startsWith('complete'))).toEqual([
      'complete:one:token-one:ok=false:record=true', 'complete:two:token-two:ok=false:record=true',
    ]);
    expect(hasRecord(SESSION)).toBe(true);
  });

  it('reports the code of a failed complete after the archive forget, still completes the others, and a retry finishes', async () => {
    const log: string[] = [];
    const header = unwrap(findHeader(p, SESSION));
    const eventsFile = join(root, unwrap(pathsForHeader(header)).events);
    const events = readFileSync(eventsFile);
    let failing = true;
    const flaky = participant('one', log, { complete: () => (failing ? err('IO_ERROR') : ok(undefined)) });

    const first = await run([SESSION], [flaky, participant('two', log)]);
    expect(first).toEqual(refusal('IO_ERROR'));
    expect(log.filter(line => line.startsWith('complete'))).toEqual([
      'complete:one:token-one:ok=true:record=false', 'complete:two:token-two:ok=true:record=false',
    ]);
    expect(existsSync(eventsFile)).toBe(false);

    // A crash that left a file of the session: the retry runs the archive forget again and every participant again.
    writeFileSync(eventsFile, events, { mode: 0o600 });
    failing = false;
    log.length = 0;
    const retry = await run([SESSION], [flaky, participant('two', log)]);
    expect(retry).toMatchObject({ exitCode: 0, stderr: [] });
    expect(log.filter(line => line.startsWith('prepare'))).toHaveLength(2);
    expect(existsSync(eventsFile)).toBe(false);
    expect(unwrap(readTombstones(p))).toHaveLength(1);
  });

  it.each([
    ['a prepare that throws', { prepare: () => { throw new Error('fixture'); } }],
    ['a prepare with no token', { prepare: () => ok({ token: 7 as unknown as string }) }],
  ])('stops with INTERNAL on %s and runs no archive forget', async (_name, script) => {
    const result = await run([SESSION], [participant('one', [], script)]);
    expect(result).toEqual(refusal('INTERNAL'));
    expect(hasRecord(SESSION)).toBe(true);
  });

  it('reports INTERNAL for a complete that throws, after the archive forget', async () => {
    const throwing = participant('one', [], { complete: () => { throw new Error('fixture'); } });
    expect(await run([SESSION], [throwing])).toEqual(refusal('INTERNAL'));
    expect(hasRecord(SESSION)).toBe(false);
  });

  it('gives the participants the same checked list: no repeat, in the order given', async () => {
    const log: string[] = [];
    await run([OTHER_SESSION, SESSION, OTHER_SESSION], [participant('one', log)]);
    expect(log[0]).toBe(`prepare:one:${OTHER_SESSION},${SESSION}:record=true`);
  });

  it('accepts an id that has no record, writes its tombstone and counts it', async () => {
    const result = await run([NEVER_SEEN]);
    expect(result).toEqual({ exitCode: 0, stdout: ['forgot 1 session', SOURCE_NOTICE], stderr: [] });
    expect(unwrap(readTombstones(p)).map(tombstone => tombstone.session_id)).toEqual([NEVER_SEEN]);
  });

  it.each([
    ['no id', [], 'BAD_INPUT'],
    ['an id that is not a session id', ['not-an-id'], 'BAD_INPUT'],
    ['an option that forget does not know', ['--all'], 'BAD_INPUT'],
    ['one bad id among good ones', [SESSION, 'not-an-id'], 'BAD_INPUT'],
    ['more ids than the archive takes', Array.from({ length: MAX_FORGET_IDS + 1 }, (_, i) => `f7347f14-76b7-40cb-91da-${String(i).padStart(12, '0')}`), 'INPUT_TOO_LARGE'],
  ] as const)('refuses %s before it calls any participant or changes any file', async (_name, args, code) => {
    const log: string[] = [];
    expect(await run(args, [participant('one', log)])).toEqual(refusal(code));
    expect(log).toEqual([]);
    expect(hasRecord(SESSION)).toBe(true);
    expect(unwrap(readTombstones(p))).toEqual([]);
  });

  it('loads every registration before the first prepare', async () => {
    const log: string[] = [];
    const loaded = { ...participant('one', log), load: () => { log.push('load:one'); return Promise.resolve(ok(undefined)); } };
    const result = await run([SESSION], [loaded]);
    expect(result).toMatchObject({ exitCode: 0, stderr: [] });
    expect(log.slice(0, 2)).toEqual(['load:one', `prepare:one:${SESSION}:record=true`]);
  });

  it('stops at a failed load with its code: no participant runs, no tombstone and no file changes', async () => {
    const log: string[] = [];
    const failed = { ...participant('one', log), load: () => { log.push('load:one'); return Promise.resolve(err('INTERNAL')); } };
    const before = snapshot(root);
    const result = await run([SESSION], [participant('two', log), failed]);
    expect(result).toEqual(refusal('INTERNAL'));
    expect(log).toEqual(['load:one']);
    expect(hasRecord(SESSION)).toBe(true);
    expect(unwrap(readTombstones(p))).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  });

  it('takes as many ids as the archive forget takes', () => {
    expect(MAX_FORGET_IDS).toBe(MAX_FORGET_SESSIONS);
  });

  it('refuses a folder that is not an active project before it calls any participant', async () => {
    const log: string[] = [];
    const bare = emptyRoot(false);
    try {
      const result = await runForget([SESSION], { cwd: bare, registry: [archiveRegistration, participant('one', log)] });
      expect(result).toEqual(refusal('NOT_A_PROJECT'));
      expect(log).toEqual([]);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('forget in a store with sessions of other agents', () => {
  const FIRST = 'move the deploy script to the tools folder';
  const SECOND = 'then run it once against the staging copy';
  const messages = [said(FIRST), replied('done'), said(SECOND)];
  const origin = { agent: 'codex', nativeId: 'orig-1' };
  const otherNotice = (label: string): string => `The source files of ${label} keep the text until ${label} deletes them.`;
  const named = (label: string, id: string): string => `${label}: ${id}. To forget it: archive forget ${id}`;

  it('deletes the named session and a copy of imported turns only, names the others and exits with 1', async () => {
    // The first copy is read before its original, so it holds the imported turns.
    const imports = messages.map(row => ({ ...row, imported: true }) as typeof row);
    const onlyImported = await agentSession(p, { agent: 'pi', nativeId: 'copy-1', rows: imports, copyOf: origin });
    const original = await agentSession(p, { ...origin, rows: messages });
    const ownTurns = await agentSession(p, {
      agent: 'pi', nativeId: 'copy-2', rows: [...imports, said('now write the release notes for it')], copyOf: origin,
    });
    const likely = await agentSession(p, { agent: 'qwen-code', nativeId: 'likely-1', rows: messages });
    const log: string[] = [];

    const result = await run(['orig-1'], [participant('one', log)]);

    expect(result).toEqual({
      exitCode: 1,
      stdout: [
        'forgot 2 sessions',
        named('copy with its own turns, not deleted', ownTurns.sessionId),
        named('likely copy, not deleted', likely.sessionId),
        otherNotice('Codex'), otherNotice('Pi'),
      ],
      stderr: [],
    });
    expect(log[0]).toBe(`prepare:one:${original.sessionId},${onlyImported.sessionId}:record=true`);
    expect([original, onlyImported, ownTurns, likely].map(one => hasRecord(one.sessionId))).toEqual([false, false, true, true]);
  });

  it('refuses a native id that fits two sessions with both citations, and changes nothing', async () => {
    const one = await agentSession(p, { agent: 'codex', nativeId: 'shared-7', rows: messages });
    const two = await agentSession(p, { agent: 'pi', nativeId: 'shared-7', rows: [said('a different message of some length')] });
    const before = snapshot(root);
    const log: string[] = [];

    const result = await run(['shared-7'], [participant('one', log)]);

    expect(result).toMatchObject({ exitCode: 1, stdout: [] });
    expect(result.stderr[0]).toBe('not done: the native id fits more than one session. Use a full session id.');
    expect(result.stderr.slice(1).sort()).toEqual([`session ${one.sessionId}#1`, `session ${two.sessionId}#1`].sort());
    expect(log).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  });

  it('says that a later copy of a session with a lost side file is not recognized, and exits with 1', async () => {
    const session = await agentSession(p, { agent: 'codex', nativeId: 'orig-1', rows: messages });
    rmSync(join(root, unwrap(pathsForHeader(unwrap(findHeader(p, session.sessionId)))).side));

    const result = await run([session.sessionId]);

    expect(result.stdout.slice(0, 2)).toEqual([
      'forgot 1 session',
      `a later copy is not recognized: ${session.sessionId}. Its .agent.json file could not be read.`,
    ]);
    expect([result.exitCode, result.stderr, hasRecord(session.sessionId)]).toEqual([1, [], false]);
  });

  const alone = [said('a task for one subagent', { mark: 'no' })];
  const subagent = async (nativeId: string, parent?: string): Promise<string> => (await agentSession(p, {
    agent: 'codex', nativeId, rows: alone, ...(parent === undefined ? {} : { parent }),
  })).sessionId;
  const below = (id: string): string => `subagent session in this forget: ${id}`;

  it('names each subagent session that it deletes, and gives the participants the same ids', async () => {
    const lead = await subagent('lead');
    const one = await subagent('one', 'lead');
    const two = await subagent('two', 'one');
    const log: string[] = [];

    const result = await run(['lead'], [participant('one', log)]);

    expect(result).toEqual({
      exitCode: 0, stderr: [], stdout: ['forgot 3 sessions', below(two), below(one), otherNotice('Codex')],
    });
    expect(log[0]).toBe(`prepare:one:${two},${one},${lead}:record=true`);
  });

  it.each([
    ['prepare', { prepare: () => err('IO_ERROR') }],
    ['complete', { complete: () => err('IO_ERROR') }],
  ] as const)('names the subagent sessions also when the %s of a module fails', async (_step, script) => {
    await subagent('lead');
    const one = await subagent('one', 'lead');

    const result = await run(['lead'], [participant('one', [], script)]);

    expect(result).toEqual({ ...refusal('IO_ERROR'), stdout: [below(one)] });
  });

  it('names the subagent sessions also when the archive forget fails', async () => {
    await subagent('lead');
    const one = await subagent('one', 'lead');

    const held = await withMaintLockAsync(p, async () => ok(await run(['lead'])));

    expect(unwrap(held)).toEqual({ ...refusal('LOCK_BUSY'), stdout: [below(one)] });
  });

  it('says that the parent can still hold text of a deleted subagent, and exits with 1', async () => {
    const lead = await subagent('lead');
    const one = await subagent('one', 'lead');

    const result = await run([one]);

    expect(result).toEqual({
      exitCode: 1, stderr: [], stdout: [
        'forgot 1 session',
        `the parent session can still hold text of the subagent, for example its result: ${lead}. ` +
          `To forget it: archive forget ${lead}`,
        otherNotice('Codex'),
      ],
    });
  });

  it('names each subagent session that stays below the depth limit, and exits with 1', async () => {
    const ids: string[] = [];
    for (let depth = 0; depth < 19; depth += 1) {
      ids.push(await subagent(`level-${depth}`, depth === 0 ? undefined : `level-${depth - 1}`));
    }

    const result = await run(['level-0']);

    const highest = ids[17] as string;
    expect([result.exitCode, result.stdout[0], result.stdout.at(-2)]).toEqual([
      1, 'forgot 17 sessions',
      `subagent session, not deleted: ${highest} (sessions below it: 1). To forget it: archive forget ${highest}`,
    ]);
  });

  const lose = (id: string): void => rmSync(join(root, unwrap(pathsForHeader(unwrap(findHeader(p, id)))).side));

  it.each([
    [1, 'it is not known if 1 session belongs to this forget, because its .agent.json file can not be read: ', ''],
    [12, 'it is not known if 12 sessions belong to this forget, because their .agent.json files can not be read: ',
      ' and 2 more'],
  ])('counts %i sessions with a lost side file, names at most 10 and exits with 1', async (count, start, end) => {
    await subagent('lead');
    const lost: string[] = [];
    for (let at = 0; at < count; at += 1) lost.push(await subagent(`lost-${at}`, 'lead'));
    lost.forEach(lose);

    const result = await run(['lead']);

    const line = result.stdout[1] ?? '';
    const listed = line.slice(start.length, line.length - end.length).split(', ');
    expect([result.exitCode, result.stdout.length, line.startsWith(start), line.endsWith(end)]).toEqual([1, 3, true, true]);
    expect([listed.length, listed.every(id => lost.includes(id))]).toEqual([Math.min(count, 10), true]);
  });

  it('names a newer session with imported text as a possible copy, and exits with 1', async () => {
    const original = await agentSession(p, { ...origin, rows: messages });
    const possible = await agentSession(p, {
      agent: 'pi', nativeId: 'pasted-1', startedAt: '2026-12-21T09:00:00.000Z',
      rows: [said('the old chat as one long pasted message', { imported: true })],
    });

    const result = await run([original.sessionId]);

    expect(result).toEqual({
      exitCode: 1, stderr: [], stdout: [
        'forgot 1 session', named('possible copy, not deleted', possible.sessionId), otherNotice('Codex'),
      ],
    });
    expect(hasRecord(possible.sessionId)).toBe(true);
  });

  it('names another agent for a session whose side file is lost', async () => {
    const id = await subagent('lead');
    lose(id);

    const result = await run([id]);

    expect(result.stdout.at(-1)).toBe(otherNotice('another agent'));
  });

  it('names the server copy of Copilot CLI', async () => {
    const session = await agentSession(p, { agent: 'copilot-cli', nativeId: 'cop-1', rows: messages });

    const result = await run([session.sessionId]);

    expect(result.stdout).toEqual([
      'forgot 1 session', `${otherNotice('Copilot CLI')} The Copilot server also keeps a copy.`,
    ]);
    expect(result.exitCode).toBe(0);
  });

  it('keeps the notice of Claude Code for a session of Claude Code next to one of another agent', async () => {
    await agentSession(p, { agent: 'codex', nativeId: 'orig-1', rows: messages });

    const result = await run([SESSION, 'orig-1']);

    expect(result.stdout).toEqual(['forgot 2 sessions', SOURCE_NOTICE, otherNotice('Codex')]);
  });

  it('names the agent of a session that --match lists', async () => {
    const session = await agentSession(p, { agent: 'codex', nativeId: 'orig-1', rows: [said('the numbat line of the notes')] });

    const result = await run(['--match', 'numbat']);

    expect(result.stdout).toEqual([`session ${session.sessionId}`, otherNotice('Codex')]);
  });

  describe('that changes after the plan', () => {
    const later = (nativeId: string, parent: string) =>
      agentSessionLater(p, { agent: 'codex', nativeId, rows: alone, parent });
    /** A participant whose `prepare` runs between a plan and its forget, so a session stored there is not in the plan. */
    const storing = (log: string[], stored: readonly { readonly put: () => void }[]): Registration => {
      const queue = [...stored];
      return participant('one', log, {
        prepare: () => {
          queue.shift()?.put();
          return ok({ token: 'token-one' });
        },
      });
    };
    const prepares = (log: readonly string[]): readonly string[] => log.filter(line => line.startsWith('prepare'));
    const outcomes = (log: readonly string[]): readonly string[] =>
      log.flatMap(line => (line.startsWith('complete') ? [line.split(':')[3] ?? ''] : []));

    it('plans again for a copy that was stored there, and deletes and names it', async () => {
      const imports = messages.map(row => ({ ...row, imported: true }) as typeof row);
      // A copy that is read before its original holds the imported turns.
      const copy = await agentSessionLater(p, { agent: 'pi', nativeId: 'copy-1', rows: imports, copyOf: origin });
      const original = await agentSession(p, { ...origin, rows: messages });
      const log: string[] = [];

      const result = await run(['orig-1'], [storing(log, [copy])]);

      expect(result).toEqual({
        exitCode: 0, stderr: [], stdout: ['forgot 2 sessions', otherNotice('Codex'), otherNotice('Pi')],
      });
      expect(prepares(log)).toEqual([
        `prepare:one:${original.sessionId}:record=true`,
        `prepare:one:${original.sessionId},${copy.sessionId}:record=true`,
      ]);
      expect(outcomes(log)).toEqual(['ok=false', 'ok=true']);
      expect([original, copy].map(one => hasRecord(one.sessionId))).toEqual([false, false]);
    });

    it('plans again for a subagent session that was stored there, and names it', async () => {
      const lead = await subagent('lead');
      const one = await later('one', 'lead');
      const log: string[] = [];

      const result = await run(['lead'], [storing(log, [one])]);

      expect(result).toEqual({
        exitCode: 0, stderr: [], stdout: ['forgot 2 sessions', below(one.sessionId), otherNotice('Codex')],
      });
      expect([lead, one.sessionId].map(hasRecord)).toEqual([false, false]);
    });

    it(`gives CONCURRENT_CHANGE and deletes nothing after ${MAX_FORGET_PLANS} plans that the store outran`, async () => {
      const lead = await subagent('lead');
      const stored = [await later('one', 'lead'), await later('two', 'lead'), await later('three', 'lead')];
      const log: string[] = [];

      const result = await run(['lead'], [storing(log, stored)]);

      expect(result).toMatchObject({ exitCode: 1, stderr: refusal('CONCURRENT_CHANGE').stderr });
      expect([prepares(log).length, outcomes(log)]).toEqual([MAX_FORGET_PLANS, ['ok=false', 'ok=false', 'ok=false']]);
      expect([lead, ...stored.map(one => one.sessionId)].map(hasRecord)).toEqual([true, true, true, true]);
      expect(unwrap(readTombstones(p))).toEqual([]);
    });

    it('makes one plan for a store that does not change', async () => {
      await subagent('lead');
      const log: string[] = [];

      const result = await run(['lead'], [storing(log, [])]);

      expect([result.exitCode, prepares(log).length, outcomes(log)]).toEqual([0, 1, ['ok=true']]);
    });
  });
});

describe('forget --match', () => {
  const hit = (...ids: string[]) => () => ok({ hits: ids.map(itemId => ({ itemId })), complete: true });

  it('lists the sessions of the archive and the items of the participants by id, with the source notice', async () => {
    const log: string[] = [];
    const result = await run(['--match', 'quokka'], [
      participant('one', log, { match: hit('note-b2c3d4e5f6a1', 'note-a1b2c3d4e5f6') }), participant('two', log, { match: hit('note-a1b2c3d4e5f6') }),
    ]);
    expect(result).toEqual({
      exitCode: 0,
      stdout: [`session ${SESSION}`, 'item note-a1b2c3d4e5f6', 'item note-b2c3d4e5f6a1', SOURCE_NOTICE],
      stderr: [],
    });
  });

  it('stops at a failed load with its code before any scan', async () => {
    const log: string[] = [];
    const failed = { ...participant('one', log), load: () => { log.push('load:one'); return Promise.resolve(err('INTERNAL')); } };
    const result = await run(['--match', 'quokka'], [failed, participant('two', log)]);
    expect(result).toEqual(refusal('INTERNAL'));
    expect(log).toEqual(['load:one']);
  });

  it('calls each participant with the same regex and the same deadline', async () => {
    const log: string[] = [];
    await run(['--match', 'qu+okka'], [participant('one', log), participant('two', log)]);
    expect(log).toEqual([`match:one:qu+okka:${MATCH_BUDGET_MS}`, `match:two:qu+okka:${MATCH_BUDGET_MS}`]);
  });

  it('says clean only when nothing matches and every scan is complete', async () => {
    const result = await run(['--match', 'zzz-no-match'], [participant('one', [])]);
    expect(result).toEqual({ exitCode: 0, stdout: ['clean', SOURCE_NOTICE], stderr: [] });
  });

  it('reports a participant result with complete false as not clean, never as clean, and exits non-zero', async () => {
    const partial = participant('one', [], { match: () => ok({ hits: [], complete: false }) });
    const result = await run(['--match', 'zzz-no-match'], [partial]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain('clean');
    expect(result.stderr).toEqual(['not clean: the search did not finish']);
  });

  it('keeps the hits that an incomplete participant found', async () => {
    const partial = participant('one', [], { match: () => ok({ hits: [{ itemId: 'note-a1b2c3d4e5f6' }], complete: false }) });
    const result = await run(['--match', 'quokka'], [partial]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toEqual([`session ${SESSION}`, 'item note-a1b2c3d4e5f6', SOURCE_NOTICE]);
  });

  it.each([
    ['an error', { match: () => err('LOCK_BUSY') }],
    ['a throw', { match: () => { throw new Error('fixture'); } }],
    ['a result of the wrong shape', { match: () => ok({ hits: 'none', complete: true } as never) }],
  ])('reports %s of a participant as not clean', async (_name, script) => {
    const result = await run(['--match', 'zzz-no-match'], [participant('one', [], script)]);
    expect(result).toMatchObject({ exitCode: 1, stderr: ['not clean: the search did not finish'] });
    expect(result.stdout).not.toContain('clean');
  });

  it('never prints an item id that holds control characters or text, and reports not clean', async () => {
    const hostile = participant('one', [], { match: hit('note-a1b2c3d4e5f6', 'x\u001b[31mred', 'a secret value here') });
    const result = await run(['--match', 'zzz-no-match'], [hostile]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.join('\n')).not.toMatch(/\u001b|secret value/u);
    expect(result.stdout).toContain('item note-a1b2c3d4e5f6');
  });

  it('prints ids and fixed lines only: no matched text', async () => {
    const result = await run(['--match', 'quokka']);
    expect(result.stdout.join('\n')).not.toContain('quokka line');
    for (const line of result.stdout) expect(line).toMatch(/^(?:session [0-9a-f-]{36}|item [a-z0-9-]+|clean)$|^The source transcript/u);
  });

  it('reports an archive session that cannot be read as not clean, and still lists the other sessions', async () => {
    const header = unwrap(findHeader(p, OTHER_SESSION));
    writeFileSync(join(root, unwrap(pathsForHeader(header)).events), 'not json\n');
    const result = await run(['--match', 'quokka']);
    expect(result).toEqual({
      exitCode: 1, stdout: [`session ${SESSION}`, SOURCE_NOTICE], stderr: ['not clean: the search did not finish'],
    });
  });

  it.each([
    ['no regex', ['--match']],
    ['an empty regex', ['--match', '']],
    ['a regex that does not compile', ['--match', '(']],
    ['a second regex', ['--match', 'a', 'b']],
    ['a regex over 1,024 characters', ['--match', 'a'.repeat(1_025)]],
  ])('refuses %s before it scans anything', async (_name, args) => {
    const log: string[] = [];
    expect(await run(args, [participant('one', log)])).toEqual(refusal('BAD_INPUT'));
    expect(log).toEqual([]);
  });

  it('changes no file under the data folder', async () => {
    const before = snapshot(root);
    await run(['--match', 'quokka'], [participant('one', [])]);
    expect(snapshot(root)).toEqual(before);
  });
});
