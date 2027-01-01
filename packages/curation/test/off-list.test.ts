// Sessions of another agent that a person stored with `archive add` and then took back with `off`. The text is
// invented. The model program is the fake `claude`.
import { readFileSync, writeFileSync } from 'node:fs';
import { addSession, storePath } from '@internal/archive';
import { parseAddedAgent } from '@internal/contract';
import type { SessionId } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { sessionIdFor } from '../../archive/src/agents/identity.js';
import { AGENTS_PATH } from '../../archive/src/store/paths.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { closeStore, openStore } from '../src/shell/db.js';
import type { CuratorRequest, CuratorRun } from '../src/shell/spawn.js';
import { commitPlan } from '../src/shell/store.js';
import { itemId, ruleItem } from './fixtures/curation-store.js';
import { useHomeTrap } from './fixtures/env.js';
import { DAY, LIMIT, T0, createRig, good, installFakeModel } from './fixtures/worker-rig.js';
import type { FakeModel, Rig } from './fixtures/worker-rig.js';

useHomeTrap();

const AGENT = 'my-agent';
const TEXT = 'zq-agent-text';

const addedId = unwrap(sessionIdFor('add', unwrap(parseAddedAgent(AGENT)), 'run-1'));

/** Store one session of six messages with `archive add`. */
async function addOne(rig: Rig): Promise<SessionId> {
  const { project } = rig.project;
  const lines = [
    { archive: 1, agent: AGENT, session: 'run-1', folder: project.root },
    ...[1, 2, 3, 4, 5, 6].map(n => ({ kind: 'prompt', text: `${TEXT} number ${n}. ${'Use a small box. '.repeat(250)}` })),
  ];
  const report = unwrap(await addSession(project, Buffer.from(lines.map(line => `${JSON.stringify(line)}\n`).join('')), { env: {} }));
  expect(report).toMatchObject({ outcome: 'stored', added: 6 });
  return addedId;
}

const decisionPath = (rig: Rig): string => storePath(rig.project.project, AGENTS_PATH);
const decide = (rig: Rig, content: string): void => writeFileSync(decisionPath(rig), content, { mode: 0o600 });

const REFUSALS = {
  off: (rig: Rig) => decide(rig, JSON.stringify({ v: 1, agents: {}, off: [AGENT] })),
  damaged: (rig: Rig) => decide(rig, '{ not the file'),
} as const;

const fake = (rig: Rig): FakeModel => installFakeModel(rig, { mode: 'valid', reply: JSON.stringify({ deltas: [] }) });

/** A curator that changes the project after the scan and the pack, and then starts the fake. */
const changedFirst = (model: FakeModel, change: () => void) => (request: CuratorRequest): CuratorRun => {
  change();
  return model.curator(request);
};

/** A note whose only source is the added session, and a review that is due. */
function reviewIsDue(rig: Rig, source: SessionId): void {
  const item = ruleItem('other', 'lesson', 'A note of an added session.', { sources: [{ sessionId: source, gone: false }] });
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(commitPlan(store, {
      nowMs: T0, guard: { generation: 1 }, items: [{ kind: 'put', item, evidence: [{ sessionId: source, seq: 1 }] }],
      budget: { maintenanceMs: T0 - DAY, lastReviewMs: T0 - DAY, reviewDue: true },
    }, LIMIT));
  } finally {
    closeStore(store);
  }
}

const sent = (model: FakeModel): boolean => model.dump()?.stdin.includes(TEXT) === true;
const usedSlots = (rig: Rig): number =>
  rig.raw(db => Number(db.prepare(`SELECT count(*) AS n FROM slots WHERE state <> 'freed'`).get()?.['n']));
const delivered = (rig: Rig, id: SessionId): number => rig.snapshot([id]).sessions[0]?.deliverSeq ?? 0;
const deliveryCursor = (rig: Rig): number => rig.snapshot().cursors.get('delivery') ?? 0;

describe('a session of an added agent goes to the model', () => {
  it('while nothing takes the agent back', async () => {
    const rig = createRig();
    await addOne(rig);
    const model = fake(rig);

    await rig.go({ curator: model.curator });

    expect(sent(model)).toBe(true);
  });

  it('in a review of a note that it supports', async () => {
    const rig = createRig();
    reviewIsDue(rig, await addOne(rig));
    const model = fake(rig);

    await rig.go({ curator: model.curator });

    expect(sent(model)).toBe(true);
  });
});

describe.each(Object.entries(REFUSALS))('with agents.json %s after archive add', (_name, refuse) => {
  it('sends no pack of the session', async () => {
    const rig = createRig();
    await addOne(rig);
    refuse(rig);
    const model = fake(rig);

    await rig.go({ curator: model.curator });

    expect(model.dump()).toBeUndefined();
  });

  it('sends no text of the session in a review', async () => {
    const rig = createRig();
    reviewIsDue(rig, await addOne(rig));
    refuse(rig);
    const model = fake(rig);

    await rig.go({ curator: model.curator });

    expect(sent(model)).toBe(false);
  });
});

describe('the last check before the model starts', () => {
  const changes: readonly (readonly [string, (rig: Rig, id: SessionId) => void])[] = [
    ['the agent is set off', rig => REFUSALS.off(rig)],
    ['the file is damaged', rig => REFUSALS.damaged(rig)],
    ['the session is deleted', (rig, id) => { rig.writer.remove(id, 'forget', false); }],
  ];

  it.each(changes)('starts no call and moves no position when %s after the scan', async (_name, change) => {
    const rig = createRig();
    const id = await addOne(rig);
    const model = fake(rig);

    const outcome = await rig.go({ curator: changedFirst(model, () => change(rig, id)) });

    expect(model.dump()).toBeUndefined();
    expect(outcome).toMatchObject({ status: 'idle', reason: 'sources-changed' });
    expect([usedSlots(rig), delivered(rig, id), deliveryCursor(rig)]).toEqual([0, 0, 0]);
    expect(rig.snapshot().budgets).toMatchObject({ failureCount: 0, backoffUntilMs: 0 });
    expect(rig.errorCodes()).toEqual([]);
  });

  it('keeps a review due when it does not start the call', async () => {
    const rig = createRig();
    reviewIsDue(rig, await addOne(rig));
    const model = fake(rig);

    const outcome = await rig.go({ curator: changedFirst(model, () => REFUSALS.off(rig)) });

    expect(model.dump()).toBeUndefined();
    expect(outcome).toMatchObject({ status: 'idle', reason: 'sources-changed' });
    expect(usedSlots(rig)).toBe(0);
    expect(rig.snapshot().budgets).toMatchObject({ reviewDue: true, lastReviewMs: T0 - DAY });
  });

  it('asks the origins of a pack of another agent one more time', async () => {
    const rig = createRig();
    await addOne(rig);
    const model = fake(rig);
    let atLaunch = 0;

    await rig.go({ curator: changedFirst(model, () => { atLaunch = rig.tap.calls.sessionOrigins; }) });

    expect(rig.tap.calls.sessionOrigins - atLaunch).toBe(1);
  });

  it('makes no new read for a pack of Claude Code, also with a damaged file', async () => {
    const rig = createRig();
    rig.seed(2, 3, 'zq-claude-text');
    REFUSALS.damaged(rig);
    const model = fake(rig);
    let atLaunch = 0;

    await rig.go({ curator: changedFirst(model, () => { atLaunch = rig.tap.calls.sessionOrigins; }) });

    expect(model.dump()?.stdin).toContain('zq-claude-text');
    expect(rig.tap.calls.sessionOrigins - atLaunch).toBe(0);
    expect(readFileSync(decisionPath(rig), 'utf8')).toBe('{ not the file');
  });

  it('gives a lesson from a project of Claude Code with a damaged file', async () => {
    const rig = createRig();
    const [id] = rig.seed(2, 3, 'zq-claude-text');
    REFUSALS.damaged(rig);
    const model = installFakeModel(rig, { mode: 'valid', reply: JSON.stringify({ deltas: [{
      kind: 'add', citations: [`${id}#1`], fields: { type: 'lesson', title: 'A title', line: 'A line.', body: 'A body.', why: 'A reason.' },
    }] }) });

    const outcome = await rig.go({ curator: model.curator });

    expect(outcome).toMatchObject({ status: 'committed', deltas: 1 });
    expect(rig.snapshot().items.map(item => item.fields.title)).toEqual(['A title']);
    expect(rig.snapshot().items.map(item => item.id)).not.toContain(itemId('other'));
  });
});
