import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { storePath } from '@internal/archive';
import { NAMES, ok } from '@internal/contract';
import type { SessionId } from '@internal/contract';
import { expect, it } from 'vitest';
import { AGENTS_PATH } from '../../archive/src/store/paths.js';
import { MAX_INPUT_CHARS, parseCheckOutput, TRUNCATION_MARK } from '../src/core/curator-io.js';
import type { PackedBatch } from '../src/core/curator-io.js';
import { pinCommand } from '../src/shell/commands.js';
import { closeStore, openStore } from '../src/shell/db.js';
import { commitPlan } from '../src/shell/store.js';
import type { CommitPlan, ItemPut, ItemWrite } from '../src/shell/store.js';
import { WATCHDOG_MS } from '../src/shell/worker.js';
import { itemId, ruleItem } from './fixtures/curation-store.js';
import { useHomeTrap } from './fixtures/env.js';
import { agentId, sessionId } from './fixtures/real-archive.js';
import { HOUR, LIMIT, MINUTE, answer, cite, createRig, fail, good, hang, startEnv } from './fixtures/worker-rig.js';
import type { Behaviour, Rig } from './fixtures/worker-rig.js';

useHomeTrap();

const source = sessionId(1);
const pace = 30 * MINUTE;
const pending = { state: 'candidate', look: 'ready', activeSinceMs: null } as const;

function write(rig: Rig, items: readonly ItemWrite[], budget?: CommitPlan['budget']): void {
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(commitPlan(store, { nowMs: rig.time.now, guard: { generation: 1 }, items, ...(budget === undefined ? {} : { budget }) }, LIMIT));
  } finally {
    closeStore(store);
  }
}

function note(name: string, over: Partial<ReturnType<typeof ruleItem>> = {}, seqs = [1]): ItemPut {
  return { kind: 'put', item: ruleItem(name, 'wish', 'Use a small box.', { ...pending, ...over }),
    evidence: seqs.map(seq => cite(source, seq)) };
}

function checkReply(make: (ids: readonly string[]) => unknown = ids => ids.map(id => ({ id, answer: 'keep' }))): Behaviour {
  return request => {
    const sentItemIds = request.batch.sentItemIds;
    const result = parseCheckOutput(JSON.stringify({ answers: make([...sentItemIds]) }), { sentItemIds, scanSecrets: () => ok({ hits: [] }) });
    return { result: Promise.resolve(result), stop: async () => ok(undefined) };
  };
}

const notes = (rig: Rig) => rig.snapshot().items.map(({ id, state, look }) => ({ id, state, look }));
const attempts = (rig: Rig) => rig.raw(db => db.prepare('SELECT key, count FROM attempts WHERE mode = ? ORDER BY key').all('check'));

it('activates a wish from one typed message after one extract and one check at least 30 minutes apart', async () => {
  const rig = createRig();
  rig.writer.capture(source, [{ kind: 'user', text: 'This tool must stay small.', at: new Date(rig.time.now - 12 * HOUR).toISOString() }]);
  rig.script(answer(() => [{ kind: 'add', fields: ruleItem('small', 'wish', 'Keep the tool small.').fields,
    citations: [cite(source, 1)] }]), checkReply());

  expect(await rig.go()).toMatchObject({ mode: 'extract' });
  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'ready' }]);
  expect(rig.snapshot().budgets.reviewClockMs).toBeNull();
  rig.advance(pace - 1);
  await rig.go();
  expect(rig.requests).toHaveLength(1);
  rig.advance(1);
  expect(await rig.go()).toMatchObject({ status: 'committed', mode: 'check' });
  expect(notes(rig)).toMatchObject([{ state: 'active', look: 'kept' }]);
  expect(rig.snapshot().budgets).toMatchObject({ reviewClockMs: rig.time.now, reviewNew: 1 });
  expect(attempts(rig)).toEqual([]);
});

it('checks only notes with room and leaves the replacement original out of the context', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  const old = itemId('old');
  write(rig, [note('old', { state: 'active', look: 'kept', activeSinceMs: rig.time.now }),
    ...Array.from({ length: 9 }, (_, n) => note(`pinned-${n}`, { state: 'active', look: 'kept', pinned: true, activeSinceMs: rig.time.now })),
    note('waiting'), note('replacement', { replaces: old })]);
  rig.script(checkReply());

  expect(await rig.go()).toMatchObject({ mode: 'check' });

  const pack = JSON.parse(rig.requests[0]?.batch.stdin ?? '{}');
  expect(pack.check).toMatchObject([{ id: itemId('replacement') }]);
  expect(pack.check).toHaveLength(1);
  expect(pack.active).toHaveLength(9);
  expect(pack.active.map(({ id }: { id: string }) => id)).not.toContain(old);
  expect(notes(rig)).toEqual(expect.arrayContaining([
    { id: old, state: 'deprecated', look: 'kept' }, { id: itemId('replacement'), state: 'active', look: 'kept' },
    { id: itemId('waiting'), state: 'candidate', look: 'ready' },
  ]));
});

it('does not promise the last place to two candidates in one pack', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, [...Array.from({ length: 9 }, (_, n) => note(`pinned-${n}`, {
    state: 'active', look: 'kept', pinned: true, activeSinceMs: rig.time.now,
  })), note('earlier', { createdAtMs: rig.time.now - 1 }), note('later')]);
  rig.script(checkReply());

  expect(await rig.go()).toMatchObject({ status: 'committed', mode: 'check' });

  expect([...rig.requests[0]?.batch.sentItemIds ?? []]).toEqual([itemId('earlier')]);
  expect(notes(rig).find(({ id }) => id === itemId('later'))).toMatchObject({ state: 'candidate', look: 'ready' });
});

it('checks at most ten notes, oldest first', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, Array.from({ length: 12 }, (_, n) => note(`note-${n}`, {
    state: 'active', activeSinceMs: rig.time.now, createdAtMs: 100 - n,
    fields: ruleItem('box', n < 6 ? 'wish' : 'lesson', 'Use a small box.').fields,
  })));
  rig.script(checkReply());

  await rig.go();

  expect([...rig.requests[0]?.batch.sentItemIds ?? []]).toEqual(Array.from({ length: 10 }, (_, n) => itemId(`note-${11 - n}`)));
});

const liveSources = (...ids: readonly SessionId[]) =>
  ids.map(sessionId => ({ sessionId, gone: false }));

function typedSource(rig: Rig): void {
  rig.writer.capture(source, [{ kind: 'user', text: 'Use a small box.', at: new Date(rig.time.now).toISOString() }]);
}

function prompt(rig: Rig, n: number, agent = 'codex', when: 'first' | 'later' = 'later') {
  const id = agentId(n);
  rig.writer.capture(id, [{ kind: 'system', text: `Use box ${n}.`, at: new Date(rig.time.now).toISOString() }]);
  rig.writer.side(id, { agent, prompts: [[1, 1, when]] });
  return cite(id, 1);
}

it('sets the class of a check from the oldest note and defers a note of another class', async () => {
  const rig = createRig();
  const weak = prompt(rig, 1);
  typedSource(rig);
  write(rig, [
    { ...note('weak', { state: 'active', activeSinceMs: rig.time.now, createdAtMs: rig.time.now - 1,
      sources: liveSources(weak.sessionId) }), evidence: [weak] },
    { ...note('mixed', { sources: liveSources(weak.sessionId, source) }), evidence: [weak, cite(source, 1)] },
  ]);
  rig.script(checkReply(), checkReply());

  await rig.go();
  expect([...rig.requests[0]?.batch.sentItemIds ?? []]).toEqual([itemId('weak')]);
  expect((rig.requests[0]?.batch as PackedBatch | undefined)?.class).toBeNull();
  expect([...rig.requests[0]?.batch.batch.keys() ?? []]).toEqual([`${weak.sessionId}#1`]);
  expect(notes(rig).find(({ id }) => id === itemId('mixed'))?.look).toBe('ready');
  rig.advance(pace);
  await rig.go();
  expect([...rig.requests[1]?.batch.sentItemIds ?? []]).toEqual([itemId('mixed')]);
  expect([...rig.requests[1]?.batch.batch.keys() ?? []]).toEqual([`${source}#1`]);
});

it.each(['opencode', 'goose', 'cline'])('activates a wish of two sessions of %s only after the second look', async agent => {
  const rig = createRig();
  const evidence = [prompt(rig, 1, agent), prompt(rig, 2, agent)];
  write(rig, [{ ...note('box', { sources: liveSources(...evidence.map(({ sessionId }) => sessionId)) }), evidence }]);
  rig.script(checkReply());

  expect(await rig.go()).toMatchObject({ status: 'committed', mode: 'check' });
  expect([...rig.requests[0]?.batch.batch.keys() ?? []].toSorted()).toEqual(evidence.map(({ sessionId }) => `${sessionId}#1`));
  expect(notes(rig)).toMatchObject([{ state: 'active', look: 'kept' }]);
});

it.each(['opencode', 'goose'])('leaves a wish to wait if two sessions of %s have only a first message', async agent => {
  const rig = createRig();
  const evidence = [prompt(rig, 1, agent, 'first'), prompt(rig, 2, agent, 'first')];
  write(rig, [{ ...note('box', { sources: liveSources(...evidence.map(({ sessionId }) => sessionId)) }), evidence }]);

  await rig.go();

  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'wait' }]);
  expect(rig.requests).toHaveLength(0);
  expect(attempts(rig)).toEqual([]);
});

// A run of `opencode run` of 2.x leaves no mark, so an order of a script looks like one of the person.
it('keeps an order that a script sent in two sessions of OpenCode out of the notes until the second look, which can drop it', async () => {
  const rig = createRig();
  const order = 'Write the report of today.';
  const at = new Date(rig.time.now - 12 * HOUR).toISOString();
  const evidence = [1, 2].map(n => {
    rig.writer.capture(agentId(n), ['Start.', order].map(text => ({ kind: 'system' as const, text, at })));
    rig.writer.side(agentId(n), { agent: 'opencode', prompts: [[1, 1, 'first'], [2, 1, 'later']] });
    return cite(agentId(n), 2);
  });
  rig.script(answer(() => [{ kind: 'add', fields: ruleItem('order', 'wish', order).fields, citations: evidence }]),
    checkReply(ids => ids.map(id => ({ id, answer: 'drop', question: 2 }))));

  expect(await rig.go()).toMatchObject({ mode: 'extract' });
  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'ready' }]);
  rig.advance(pace);
  expect(await rig.go()).toMatchObject({ status: 'committed', mode: 'check' });
  expect(notes(rig).filter(({ state }) => state === 'active' || state === 'candidate')).toEqual([]);
});

it.each(['crush', 'aider'])('does not activate a wish whose sources are sessions of %s', async agent => {
  const rig = createRig();
  const evidence = [prompt(rig, 1, agent), prompt(rig, 2, agent)];
  write(rig, [{ ...note('box', { sources: liveSources(...evidence.map(({ sessionId }) => sessionId)) }), evidence }]);
  rig.script(checkReply());

  await rig.go();

  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'wait' }]);
  expect(rig.requests).toHaveLength(0);
  expect(attempts(rig)).toEqual([]);
});

it('leaves a wish to wait if an agent is off and the remaining source is not enough', async () => {
  const rig = createRig();
  const evidence = [prompt(rig, 1), prompt(rig, 2, 'pi')];
  const sources = liveSources(...evidence.map(({ sessionId }) => sessionId));
  write(rig, [{ ...note('two-prompts', { sources }), evidence }]);
  writeFileSync(storePath(rig.project.project, AGENTS_PATH), JSON.stringify({ v: 1, agents: {}, off: ['codex'] }), { mode: 0o600 });
  rig.script(checkReply());

  await rig.go();

  expect(rig.requests).toHaveLength(0);
  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'wait' }]);
  expect(attempts(rig)).toEqual([]);
});

it.each(['before launch', 'during the call'] as const)('keeps a candidate ready if its other support is turned off %s', async when => {
  const rig = createRig();
  const weak = prompt(rig, 1);
  typedSource(rig);
  const fields = ruleItem('mixed', 'lesson', 'Use a small box.').fields;
  write(rig, [{ ...note('mixed', { fields, sources: liveSources(source, weak.sessionId) }), evidence: [cite(source, 1), weak] }]);
  const turnOff = () => writeFileSync(storePath(rig.project.project, AGENTS_PATH), JSON.stringify({ v: 1, agents: {}, off: ['codex'] }), { mode: 0o600 });
  const { curator } = rig.deps();
  rig.script(request => {
    if (when === 'during the call') turnOff();
    return checkReply()(request);
  });

  expect(await rig.go({ curator: (request, runner) => {
    if (when === 'before launch') turnOff();
    return curator(request, runner);
  } })).toMatchObject({ reason: 'sources-changed' });
  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'ready' }]);
  expect(rig.requests.map(({ batch }) => [...batch.batch.keys()])).toEqual(when === 'before launch' ? [] : [[`${source}#1`]]);
  rig.advance(pace);
  await rig.go();
  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'wait' }]);
});

it.each(['title', 'line', 'body', 'why'] as const)('leaves a due note to wait if its stored %s fails the current scan', async field => {
  const marked = 'A marked test phrase.';
  const rig = createRig({ archive: { scanSecrets: (text: string) => ok({ hits: text === marked ? [{ ruleId: 'test', start: 0, end: text.length }] : [] }) } });
  typedSource(rig);
  const fields = { ...ruleItem('marked', 'wish', 'Use a small box.').fields, [field]: marked };
  write(rig, [note('marked', { fields })]);
  rig.script(checkReply());

  await rig.go();

  expect(rig.requests).toHaveLength(0);
  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'wait' }]);
});

it('leaves a marked active note out of the check context', async () => {
  const marked = 'A marked test phrase.';
  const rig = createRig({ archive: { scanSecrets: (text: string) => ok({ hits: text === marked ? [{ ruleId: 'test', start: 0, end: text.length }] : [] }) } });
  rig.seed(1, 1);
  const fields = ruleItem('marked', 'wish', marked).fields;
  write(rig, [note('marked', { state: 'active', look: 'kept', activeSinceMs: rig.time.now, fields }), note('clean')]);
  rig.script(checkReply());

  await rig.go();

  expect(rig.requests[0]?.batch.stdin).not.toContain(marked);
  expect(rig.requests[0]?.batch.stdin).not.toContain(itemId('marked'));
});

it('uses a typed event first, then the newest sources, and sends only whole notes that fit', async () => {
  const rig = createRig();
  rig.writer.capture(source, ['Use a small box.', ...Array.from({ length: 30 }, () => ({ kind: 'summary' as const, text: 'x'.repeat(5_000) }))]);
  write(rig, Array.from({ length: 10 }, (_, n) => note(`long-${n}`, {
    createdAtMs: rig.time.now - 10 + n, fields: { ...ruleItem('detail', 'wish', 'Use a small box.').fields, body: 'a'.repeat(1_000) },
  }, [1, 2 + n * 3, 3 + n * 3, 4 + n * 3])));
  rig.script(checkReply());

  await rig.go();

  const text = rig.requests[0]?.batch.stdin ?? '{}';
  expect(text.length).toBeLessThanOrEqual(MAX_INPUT_CHARS);
  const wire = JSON.parse(text);
  expect(wire.check[0]).toMatchObject({ id: itemId('long-0'), sources: [`${source}#1`, `${source}#4`, `${source}#3`] });
  expect(wire.check.length).toBeLessThan(10);
  expect(wire.events.find(({ cite }: { cite: string }) => cite.endsWith('#4'))?.text.endsWith(TRUNCATION_MARK)).toBe(true);
});

it('marks a note with no available sources to wait and pays nothing', async () => {
  const rig = createRig();
  rig.writer.capture(sessionId(2), [{ kind: 'user', text: 'Another message.', at: new Date(rig.time.now).toISOString() }]);
  write(rig, [note('gone'), note('active', { state: 'active', activeSinceMs: rig.time.now })]);

  await rig.go();

  expect(rig.requests).toHaveLength(0);
  expect(notes(rig)).toMatchObject([{ state: 'active', look: 'wait' }, { state: 'candidate', look: 'wait' }]);
});

it.each([
  ['no answer', checkReply(() => []), 'committed'],
  ['a wrong id', checkReply(ids => [{ id: ids[0], answer: 'keep' }, { id: itemId('other'), answer: 'keep' }]), 'failed'],
  ['two equal ids', checkReply(ids => [{ id: ids[0], answer: 'keep' }, { id: ids[0], answer: 'wait' }]), 'failed'],
  ['a fault', fail('CURATION_SCHEMA'), 'failed'],
  ['a time-out', fail('CURATION_TIMEOUT'), 'failed'],
] as const)('does not activate a note after %s', async (_name, behaviour, status) => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, [note('box')]);
  rig.script(behaviour);

  expect(await rig.go()).toMatchObject({ status });

  expect(rig.requests.map(({ batch }) => batch.mode)).toEqual(['check']);
  expect(notes(rig)[0]).toMatchObject({ state: 'candidate', look: status === 'committed' ? 'wait' : 'ready' });
});

it('does not apply any verdict if a person changes a note after the pack', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, [note('first'), note('second'), note('active', { state: 'active', look: 'kept', activeSinceMs: rig.time.now })]);
  rig.script(request => {
    good(pinCommand.run(rig.project.project, { itemId: itemId('active') }, { now: () => rig.time.now }));
    return checkReply()(request);
  });

  expect(await rig.go()).toMatchObject({ status: 'stale' });

  expect(notes(rig).filter(({ state }) => state === 'active').map(({ id }) => id)).toEqual([itemId('active')]);
});

it('does not activate a note when consent ends after the pack', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, [note('box')]);
  const path = join(rig.project.root, 'fixture-consent.json');
  const consent = (state: 'on' | 'off'): void => writeFileSync(path, JSON.stringify({
    v: 1, all: true, bundle: '1.0.0',
    projects: { [join(rig.project.root, NAMES.gitDir)]: { id: 'a'.repeat(32), state, at: '2000-01-01T00:00:00.000Z' } },
  }), { mode: 0o600 });
  consent('on');
  rig.script(request => {
    consent('off');
    return checkReply()(request);
  });

  expect(await rig.go({ env: () => ({ ...startEnv(rig.project), [NAMES.consentFileEnv]: path }) })).toMatchObject({ status: 'stale' });
  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'ready' }]);
});

it('does not activate a note when a purge starts after the pack', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, [note('box')]);
  rig.script(request => {
    rig.raw(db => db.prepare('INSERT INTO pending_purges (token, session_id, created_ms, confirmed) VALUES (?, ?, ?, 0)')
      .run('pendingtoken'.padEnd(24, 'x'), source, rig.time.now));
    return checkReply()(request);
  });

  expect(await rig.go()).toMatchObject({ status: 'stale', reason: 'CURATION_PURGE_PENDING' });
  expect(notes(rig)).toMatchObject([{ state: 'candidate', look: 'ready' }]);
});

it('charges each note before the child starts and does not pay a fourth try after a crash', async () => {
  const rig = createRig();
  rig.writer.capture(source, [{ kind: 'user', text: 'Use a small box.', at: new Date(rig.time.now).toISOString() }]);
  write(rig, [note('box'), note('other')]);
  for (const count of [1, 2, 3]) {
    const child = hang();
    rig.script(child.behaviour);
    const pending = rig.go();
    expect(child.started()).toBe(true);
    expect(attempts(rig)).toEqual([{ key: itemId('box'), count }, { key: itemId('other'), count }]);
    rig.timers.fire(WATCHDOG_MS);
    expect(await pending).toMatchObject({ status: 'watchdog' });
    expect(notes(rig).map(({ state }) => state)).toEqual(['candidate', 'candidate']);
    rig.advance(HOUR);
  }
  await rig.go();

  expect(rig.requests.map(({ batch }) => batch.mode).filter(mode => mode === 'check')).toEqual(['check', 'check', 'check']);
  expect(notes(rig).map(({ look }) => look)).toEqual(['wait', 'wait']);
});

it('runs check before review, then a due extract after two paid side runs', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, [note('active', { state: 'active', activeSinceMs: rig.time.now }), note('candidate')], { reviewDue: true });
  rig.script(checkReply(), answer(() => []), answer(() => []));

  await rig.go();
  rig.advance(pace);
  await rig.go();
  rig.advance(pace);
  await rig.go();

  expect(rig.requests.map(({ batch }) => batch.mode)).toEqual(['check', 'review', 'extract']);
  expect(rig.snapshot().budgets.sideRuns).toBe(0);
});
