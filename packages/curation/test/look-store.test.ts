import { afterEach, expect, it } from 'vitest';
import type { SessionId } from '@internal/contract';
import type { ItemId } from '../src/core/schema.js';
import type { Store } from '../src/shell/db.js';
import * as store from '../src/shell/store.js';
import { planDeltas } from '../src/shell/worker-commit.js';
import type { DeltaPlanInput } from '../src/shell/worker-commit.js';
import { closeAll, commitItems, good, itemId, LIMIT, openFixtureStore, put, rawDb, sessionId, T0 } from './fixtures/curation-store.js';
import type { StoreEnv } from './fixtures/curation-store.js';
import { createTestProject } from './fixtures/env.js';

const opened: Store[] = [];
afterEach(() => closeAll(opened));

const original = itemId('original');
const source = sessionId(2);
const fields = { type: 'wish', title: 'A new choice', line: 'Use a small box.', body: 'It fits.', why: 'Space is limited.' } as const;

function fixture(): StoreEnv {
  const env = openFixtureStore(createTestProject(), opened);
  commitItems(env, [put('original', 'wish', 'Use a large box.', { look: 'ready' })]);
  return env;
}

function reply(env: StoreEnv, deltas: DeltaPlanInput['deltas'], suffix: string, session: SessionId = source) {
  const guard = { generation: 1 };
  return store.commitBuiltPlan(env.store, { deadline: LIMIT, guard }, tx => {
    const input: DeltaPlanInput = {
      mode: 'extract', deltas, nowMs: T0 + 20, suffix: () => suffix.repeat(2),
      batch: new Map([[`${session}#1`, { kind: 'user', agent: 'main', trust: 1, mark: 'typed', atMs: T0 + 20 }]]),
      facts: { sessions: new Map([[session, { group: session, claude: true, trust: 1 }]]), links: new Map() },
    };
    const planned = planDeltas(tx, input);
    return planned.ok ? { ok: true, value: { ...planned.value, guard, nowMs: input.nowMs } } : planned;
  });
}

const supersede = { kind: 'supersede', itemId: original, fields, citations: [{ sessionId: source, seq: 1 }] } as const;

function notes(env: StoreEnv) {
  return good(store.readSnapshot(env.store, { deadline: LIMIT })).items;
}

function mutate(env: StoreEnv, mutation: store.UserMutation, id: ItemId) {
  const { identity } = good(store.readSnapshot(env.store, { deadline: LIMIT }));
  return store.applyUserMutation(env.store, { mutation, itemId: id, generation: 1, nowMs: T0 + 30,
    replacementAge: { revision: identity.revision, older: false } }, LIMIT);
}

it('stores a patch as a ready replacement with the live links of the original', () => {
  const env = fixture();
  const patch = { kind: 'patch', itemId: original, fields: { line: fields.line }, citations: supersede.citations } as const;

  expect(reply(env, [patch], 'aaaaaa')).toMatchObject({ ok: true });

  expect(notes(env)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: original, state: 'active', fields: expect.objectContaining({ line: 'Use a large box.' }) }),
    expect.objectContaining({ state: 'candidate', look: 'ready', replaces: original,
      sources: [{ sessionId: sessionId(1), gone: false }, { sessionId: source, gone: false }] }),
  ]));
});

it('leaves one waiting replacement when a newer proposal names the same note', () => {
  const env = fixture();
  good(reply(env, [supersede], 'aaaaaa'));
  good(reply(env, [supersede], 'bbbbbb'));

  expect(notes(env).filter(note => note.state === 'candidate').map(note => note.id.at(-1))).toEqual(['b']);
});

it('detaches a replacement when the original leaves the active list', () => {
  const env = fixture();
  good(reply(env, [supersede], 'aaaaaa'));
  good(mutate(env, 'retire', original));

  expect(notes(env).find(note => note.state === 'candidate')).toMatchObject({ replaces: null, look: 'wait' });
});

it('keeps a decision of the user on accept and pin', () => {
  const env = fixture();
  commitItems(env, [put('waiting', 'wish', 'Use a flat box.', { state: 'candidate', activeSinceMs: null })]);
  good(mutate(env, 'accept', itemId('waiting')));
  good(mutate(env, 'pin', original));

  expect(notes(env).map(note => note.look)).toEqual(['kept', 'kept']);
});

it('exchanges notes on accept and uses the active place of the original', () => {
  const env = fixture();
  commitItems(env, Array.from({ length: 9 }, (_, i) => put(`other${i}`, 'wish', 'Use a marked box.')));
  good(reply(env, [supersede], 'aaaaaa'));
  const next = notes(env).find(note => note.state === 'candidate');
  expect(next).toBeDefined();

  if (next !== undefined) expect(mutate(env, 'accept', next.id)).toMatchObject({ ok: true });

  expect(notes(env).find(note => note.id === original)?.state).toBe('deprecated');
  expect(notes(env).find(note => note.id === next?.id)).toMatchObject({ state: 'active', look: 'kept', replaces: original });
});

it('refuses to exchange notes when the user pins the original after the proposal', () => {
  const env = fixture();
  good(reply(env, [supersede], 'aaaaaa'));
  const next = notes(env).find(note => note.state === 'candidate');
  good(mutate(env, 'pin', original));

  expect(next && mutate(env, 'accept', next.id)).toMatchObject({ ok: false, error: { code: 'CURATION_PINNED' } });
  expect(notes(env).find(note => note.id === original)?.state).toBe('active');
});

it('refuses older evidence and keeps both states unchanged', () => {
  const env = fixture();
  good(reply(env, [supersede], 'aaaaaa'));
  const snapshot = good(store.readSnapshot(env.store, { deadline: LIMIT }));
  const next = snapshot.items.find(note => note.state === 'candidate');
  expect(next).toBeDefined();
  if (next === undefined) return;

  const result = store.commitLook(env.store, { itemId: next.id, nowMs: T0 + 30, guard: { generation: 1 },
    replacementAge: { revision: snapshot.identity.revision, older: true }, verdict: { kind: 'keep' } }, LIMIT);

  expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_EVIDENCE' } });
  expect(notes(env).map(note => note.state).sort()).toEqual(['active', 'candidate']);
});

it('repairs active text in place and lets a person restore its last text', () => {
  const env = fixture();
  const result = store.commitLook(env.store, {
    itemId: original, nowMs: T0 + 30, guard: { generation: 1 },
    verdict: { kind: 'repair', fields: { line: fields.line } },
  }, LIMIT);

  expect(result).toMatchObject({ ok: true });
  expect(notes(env)[0]).toMatchObject({ id: original, look: 'kept', fields: { line: fields.line } });
  good(mutate(env, 'restore', original));
  expect(notes(env)[0]).toMatchObject({ id: original, look: 'kept', fields: { line: 'Use a large box.' } });
});

it('does not save a previous text when the original stays active', () => {
  const env = fixture();
  good(reply(env, [supersede], 'aaaaaa'));

  expect(rawDb(env, db => db.prepare('SELECT count(*) AS n FROM history').get())?.n).toBe(0);
});
