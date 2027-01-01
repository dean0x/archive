import { afterEach, expect, it } from 'vitest';
import { ok } from '@internal/contract';
import type { ArchiveEvent, SessionId } from '@internal/contract';
import { acceptCommand } from '../src/shell/commands.js';
import { withTx } from '../src/shell/db.js';
import { readReplacementAge } from '../src/shell/worker-facts.js';
import { readyChecks } from '../src/core/check-pack.js';
import { ITEM_STATES } from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import type { ItemId } from '../src/core/schema.js';
import type { Store } from '../src/shell/db.js';
import * as store from '../src/shell/store.js';
import { archive, noStages } from '../src/shell/ports.js';
import { purgeItems, purgeSessions } from '../src/shell/purge-tx.js';
import { planDeltas, planMaintenance } from '../src/shell/worker-commit.js';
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

function reply(env: StoreEnv, deltas: DeltaPlanInput['deltas'], suffix: string, session: SessionId = source,
  options: Partial<Pick<DeltaPlanInput, 'waitingTrust' | 'onFull'>> & { readonly trust?: 1 | 2 | 3 } = {}) {
  const { trust = 1, ...waiting } = options;
  const guard = { generation: 1 };
  return store.commitBuiltPlan(env.store, { deadline: LIMIT, guard }, tx => {
    const input: DeltaPlanInput = {
      mode: 'extract', deltas, nowMs: T0 + 20, suffix: () => suffix.repeat(2),
      batch: new Map([[`${session}#1`, { kind: 'user', agent: 'main', trust, mark: 'typed', atMs: T0 + 20 }]]),
      facts: { sessions: new Map([[session, { group: session, claude: trust === 1, trust }]]), links: new Map() },
      ...waiting,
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

it.each([false, true])('purges a patch and its text copies with a gone source (buried: %s)', buried => {
  const env = fixture();
  rawDb(env, db => db.prepare('UPDATE item_sources SET gone = 1 WHERE item_id = ?').run(original));
  const next = propose(env, 'patch', source);
  commitItems(env, [{ kind: 'put', item: { ...next, fields: { ...next.fields, line: 'Use a flat box.' } } }]);
  if (buried) commitItems(env, [{ kind: 'bury', itemId: next.id, reason: 'The note expired.' }]);
  const copies = () => rawDb(env, db => db.prepare(`SELECT body FROM items WHERE id = ?
    UNION ALL SELECT body FROM history WHERE item_id = ?
    UNION ALL SELECT body FROM graveyard WHERE item_id = ?`).all(next.id, next.id, next.id));
  expect(copies()).toEqual([{ body: 'Body original' }, { body: 'Body original' }]);

  good(purgeSessions(env.store, { archive, stages: noStages, now: () => T0 + 40, busyMs: 2_000 }, [sessionId(1)]));

  expect(copies()).toEqual([]);
});

it('clears the review clock when the last active note is purged', () => {
  const env = fixture();
  rawDb(env, db => db.prepare('UPDATE budgets SET review_clock_ms = ?').run(T0));

  good(purgeItems(env.store, { archive, stages: noStages, now: () => T0 + 40, busyMs: 2_000 }, [original]));

  expect(good(store.readSnapshot(env.store, { deadline: LIMIT })).budgets.reviewClockMs).toBeNull();
});

it('keeps a retired proposal in the chain when a newer one takes its place', () => {
  const env = fixture();
  good(reply(env, [supersede], 'aaaaaa'));
  const earlier = waiting(env);
  good(reply(env, [supersede], 'bbbbbb'));
  const later = waiting(env);

  expect(notes(env).filter(note => note.state === 'candidate').map(note => note.id)).toEqual([later.id]);
  good(mutate(env, 'accept', later.id));
  good(mutate(env, 'restore', earlier.id));

  expect(notes(env).filter(note => note.state === 'active').map(note => note.id)).toEqual([earlier.id]);
});

it('detaches a replacement when the original leaves the active list', () => {
  const env = fixture();
  good(reply(env, [supersede], 'aaaaaa'));
  good(mutate(env, 'retire', original));

  expect(notes(env).find(note => note.state === 'candidate')).toMatchObject({ replaces: null, look: 'wait' });
});

it.each(['accept', 'keep'] as const)('refuses a stale %s after the original retires', action => {
  const env = fixture();
  const next = propose(env, 'supersede', source);
  const { identity } = good(store.readSnapshot(env.store, { deadline: LIMIT }));
  const request = { itemId: next.id, nowMs: T0 + 40, replacementAge: { revision: identity.revision, older: false } };
  good(mutate(env, 'retire', original));

  const result = action === 'accept'
    ? store.applyUserMutation(env.store, { ...request, generation: 1, mutation: 'accept' }, LIMIT)
    : store.commitLook(env.store, { ...request, guard: { generation: 1 }, verdict: { kind: 'keep' } }, LIMIT);

  expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
  expect(waiting(env)).toMatchObject({ id: next.id, replaces: null, look: 'wait' });
});

it('keeps a decision of the user on accept and pin', () => {
  const env = fixture();
  commitItems(env, [put('waiting', 'wish', 'Use a flat box.', { state: 'candidate', activeSinceMs: null })]);
  good(mutate(env, 'accept', itemId('waiting')));
  good(mutate(env, 'pin', original));

  expect(notes(env).map(note => note.look)).toEqual(['kept', 'kept']);
});

it.each(['none', 'ready', 'wait'] as const)('keeps a candidate look of %s on pin and unpin', look => {
  const env = fixture();
  const id = itemId('waiting');
  commitItems(env, [put('waiting', 'wish', 'Use a flat box.', { state: 'candidate', activeSinceMs: null, look })]);

  expect(good(mutate(env, 'pin', id)).item).toMatchObject({ look, pinned: true });
  expect(good(mutate(env, 'unpin', id)).item).toMatchObject({ look, pinned: false });
});

it.each(['none', 'wait'] as const)('makes a pinned candidate with look %s ready after new support', look => {
  const env = fixture();
  const id = itemId('waiting');
  commitItems(env, [put('waiting', 'wish', 'Use a flat box.', { state: 'candidate', activeSinceMs: null, look, pinned: true })]);
  good(reply(env, [{ kind: 'reinforce', itemId: id, citations: supersede.citations }], 'aaaaaa'));

  expect(waiting(env)).toMatchObject({ id, look: 'ready', pinned: true });
});

it('excludes a ready pinned candidate from the second look', () => {
  const env = fixture();
  const id = itemId('waiting');
  commitItems(env, [put('waiting', 'wish', 'Use a flat box.', {
    state: 'candidate', activeSinceMs: null, look: 'ready', pinned: true,
  })]);
  const counts = { active: { wish: 1, lesson: 0, pitfall: 0, decision: 0 }, candidates: 1 };

  expect(readyChecks(notes(env), counts, T0 + 30).map(item => item.id)).not.toContain(id);
  good(mutate(env, 'unpin', id));
  expect(readyChecks(notes(env), counts, T0 + 30).map(item => item.id)).toContain(id);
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

const datedArchive: typeof archive = {
  ...archive,
  sessionOrigins: () => ok(new Map([sessionId(1), source].map(id => [id, { agent: 'claude-code', class: 1, notes: 'yes',
    prompts: null, imported: [], undone: [], estimated: [], replaced: [] }]))),
  readEvents: (_, id, { afterSeq }) => {
    const seq = (afterSeq ?? 0) + 1;
    const event: ArchiveEvent = { seq, ts: new Date(T0 + Number(id.slice(-4)) * 100 + seq).toISOString(),
      kind: 'user', agent: 'main', tool: null, tool_use_id: null, head: null, text: 'Use a box.',
      truncated: false, redactions: 0, source_uid: `h:${'0'.repeat(32)}` };
    return ok({ events: [event], lastSeq: seq });
  },
};

function waiting(env: StoreEnv) {
  const candidate = notes(env).find(note => note.state === 'candidate');
  if (candidate === undefined) throw new Error('No waiting replacement');
  return candidate;
}

function propose(env: StoreEnv, kind: 'patch' | 'supersede', session: SessionId) {
  const citations = [{ sessionId: session, seq: 1 }];
  good(reply(env, [kind === 'patch' ? { kind, itemId: original, fields: { line: fields.line }, citations }
    : { ...supersede, citations }], 'aaaaaa', session));
  return waiting(env);
}

function exchange(env: StoreEnv, id: ItemId, action: 'accept' | 'keep', facts = datedArchive) {
  if (action === 'accept') return acceptCommand.run(env.project, { itemId: id }, { archive: facts });
  const sources = good(withTx(env.store, { mode: 'read', deadline: LIMIT }, tx => store.replacementSourcesIn(tx, id)));
  if (sources === null) throw new Error('No replacement sources');
  const { identity } = good(store.readSnapshot(env.store, { deadline: LIMIT }));
  const replacementAge = good(readReplacementAge(env.project, facts, sources, identity.revision));
  return store.commitLook(env.store, { itemId: id, nowMs: T0 + 30, guard: { generation: 1 },
    replacementAge, verdict: { kind: 'keep' } }, LIMIT);
}

it.each([['patch', 'accept'], ['patch', 'keep'], ['supersede', 'accept'], ['supersede', 'keep']] as const)(
  'exchanges a %s with %s when its support is as new as the original', (kind, action) => {
    const env = fixture();
    const next = propose(env, kind, sessionId(1));

    expect(exchange(env, next.id, action)).toMatchObject({ ok: true });

    expect(notes(env).filter(note => note.state === 'active').map(note => note.id)).toEqual([next.id]);
  },
);

it.each([['patch', 'accept'], ['patch', 'keep'], ['supersede', 'accept'], ['supersede', 'keep']] as const)(
  'does not exchange a %s with %s after a newer typed reinforcement', (kind, action) => {
    const env = fixture();
    const next = propose(env, kind, sessionId(1));
    good(reply(env, [{ kind: 'reinforce', itemId: original, citations: supersede.citations }], 'bbbbbb'));

    expect(exchange(env, next.id, action)).toMatchObject(action === 'keep' ? { ok: true }
      : { ok: false, error: { code: 'CURATION_EVIDENCE' } });

    expect(notes(env).filter(note => note.state === 'active').map(note => note.id)).toEqual([original]);
    expect(waiting(env)).toMatchObject({ id: next.id, look: action === 'keep' ? 'wait' : 'ready' });
  },
);

it.each(['accept', 'keep'] as const)('exchanges a typed proposal with %s despite a newer untyped prompt', action => {
  const env = fixture();
  const next = propose(env, 'supersede', source);
  const facts = markedArchive(false);

  expect(exchange(env, next.id, action, facts)).toMatchObject({ ok: true });

  expect(notes(env).filter(note => note.state === 'active').map(note => note.id)).toEqual([next.id]);
});

it.each(['accept', 'keep'] as const)('refuses %s when a newer typed event is behind a strong prompt', action => {
  const env = fixture();
  rawDb(env, db => db.prepare('INSERT INTO item_sources VALUES (?, ?, 2, 0)').run(original, sessionId(1)));
  const next = propose(env, 'supersede', source);

  exchange(env, next.id, action, markedArchive(true));

  expect(notes(env).filter(note => note.state === 'active').map(note => note.id)).toEqual([original]);
});

it.each(['accept', 'keep'] as const)('refuses %s of a strong proposal against a newer strong prompt', action => {
  const env = fixture();
  const id = itemId('proposal');
  const evidence = [source, sessionId(3)].map(sessionId => ({ sessionId, seq: 1 }));
  commitItems(env, [{ kind: 'put', item: { id, fields, state: 'candidate', pinned: false, look: 'ready',
    replaces: original, activeSinceMs: null, createdAtMs: T0,
    sources: evidence.map(({ sessionId }) => ({ sessionId, gone: false })) }, evidence }]);

  exchange(env, id, action, markedArchive(false, 'later'));

  expect(notes(env).filter(note => note.state === 'active').map(note => note.id)).toEqual([original]);
});

function markedArchive(typedBehind: boolean, own: 'typed' | 'later' = 'typed'): typeof archive {
  return {
    ...datedArchive,
    sessionOrigins: () => ok(new Map([sessionId(1), source, sessionId(3)].map(id => [id, { agent: 'codex', class: 1, notes: 'yes', imported: [],
      undone: [], estimated: [], replaced: [], prompts: id !== sessionId(1) ? [[1, 1, own]]
        : typedBehind ? [[1, 1, 'typed'], [2, 1, 'later']] : [[1, 1, 'later']] }]))),
    readEvents: (project, id, options) => {
      const page = datedArchive.readEvents(project, id, options);
      if (!page.ok || id !== sessionId(1)) return page;
      return ok({ ...page.value, events: page.value.events.map(event =>
        ({ ...event, ts: new Date(T0 + 400 + event.seq).toISOString() })) });
    },
  };
}

it('accepts a patch with a newer typed event when the original has 60 event links', () => {
  const env = fixture();
  rawDb(env, db => {
    const insert = db.prepare('INSERT INTO item_sources (item_id, session_id, seq, gone) VALUES (?, ?, ?, 0)');
    for (let seq = 2; seq <= 60; seq++) insert.run(original, sessionId(1), seq);
  });
  const next = propose(env, 'patch', source);

  expect(exchange(env, next.id, 'accept')).toMatchObject({ ok: true });
  expect(notes(env).filter(note => note.state === 'active').map(note => note.id)).toEqual([next.id]);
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

it.each([
  { look: 'ready', restored: 'ready' }, { look: 'wait', restored: 'ready' }, { look: 'none', restored: 'none' },
] as const)('restores candidate text with look $look as $restored', ({ look, restored }) => {
  const env = fixture();
  const id = itemId('waiting');
  const candidate = { state: 'candidate', activeSinceMs: null } as const;
  commitItems(env, [put('waiting', 'wish', 'Use a marked box.', { ...candidate, look })]);
  commitItems(env, [put('waiting', 'wish', 'Use a flat box.', { ...candidate, look })]);

  expect(good(mutate(env, 'restore', id)).item).toMatchObject({
    state: 'candidate', look: restored, fields: { line: 'Use a marked box.' },
  });
});

it('restores each note through the middle link, also when that link is in the graveyard', () => {
  const env = fixture();
  good(reply(env, [supersede], 'aaaaaa'));
  const middle = notes(env).find(note => note.state === 'candidate');
  expect(middle).toBeDefined();
  if (middle === undefined) return;
  good(mutate(env, 'accept', middle.id));
  good(reply(env, [{ ...supersede, itemId: middle.id }], 'bbbbbb'));
  const newest = notes(env).find(note => note.state === 'candidate');
  expect(newest).toBeDefined();
  if (newest === undefined) return;
  good(mutate(env, 'accept', newest.id));
  commitItems(env, [{ kind: 'bury', itemId: middle.id, reason: 'The note expired.' }]);

  for (const id of [original, middle.id, newest.id, original]) {
    expect(mutate(env, 'restore', id)).toMatchObject({ ok: true });
    expect(notes(env).filter(note => note.state === 'active').map(note => note.id)).toEqual([id]);
    expect(notes(env).find(note => note.id === id)?.look).toBe('kept');
  }
});

it('does not save a previous text when the original stays active', () => {
  const env = fixture();
  good(reply(env, [supersede], 'aaaaaa'));

  expect(rawDb(env, db => db.prepare('SELECT count(*) AS n FROM history').get())?.n).toBe(0);
});

type ChainMove = 'supersede' | 'patch' | 'keep' | 'drop' | 'accept' | 'restore' | 'retire' | 'pin' | 'maintain' | 'purge';
const chainMoves: readonly ChainMove[] = ['supersede', 'patch', 'keep', 'drop', 'accept', 'restore', 'retire', 'pin', 'maintain', 'purge'];

function chainView(env: StoreEnv) {
  const snapshot = good(store.readSnapshot(env.store, { deadline: LIMIT, states: ITEM_STATES }));
  const graves = rawDb(env, db => db.prepare('SELECT item_id FROM graveyard ORDER BY id DESC').all());
  const buried = graves.map(row => good(parseItemId(row.item_id)));
  return { ...snapshot, buried, active: snapshot.items.find(note => note.state === 'active'),
    candidate: snapshot.items.find(note => note.state === 'candidate'),
    restoreId: snapshot.items.find(note => note.state === 'retired')?.id ?? buried[0] ??
      snapshot.items.find(note => note.state === 'deprecated')?.id };
}

type ChainView = ReturnType<typeof chainView>;

function runChainMove(env: StoreEnv, kind: ChainMove, step: number, view: ChainView) {
  const { active, candidate, restoreId, identity } = view;
  const guard = { generation: 1 };
  const nowMs = T0 + 40 + step;
  switch (kind) {
    case 'patch':
    case 'supersede':
      if (active !== undefined) return reply(env, { patch: [{ ...supersede, kind: 'patch' as const, itemId: active.id,
        fields: { line: fields.line } }], supersede: [{ ...supersede, itemId: active.id }] }[kind], `move${String(step).padStart(2, '0')}`);
      return undefined;
    case 'keep':
    case 'drop': {
      if (candidate === undefined) return undefined;
      const verdict = kind === 'keep' ? { kind } : { kind, reason: 'The note does not help.' };
      return store.commitLook(env.store, { itemId: candidate.id, verdict, nowMs, guard,
        replacementAge: { revision: identity.revision, older: false } }, LIMIT);
    }
    case 'accept': return candidate === undefined ? undefined : mutate(env, kind, candidate.id);
    case 'restore': return restoreId === undefined ? undefined : mutate(env, kind, restoreId);
    case 'retire':
    case 'pin': return active === undefined ? undefined : mutate(env, kind, active.id);
    case 'maintain': return store.commitBuiltPlan(env.store, { guard, deadline: LIMIT }, tx => {
      const plan = planMaintenance(tx, nowMs + 90 * 86_400_000, new Map());
      return plan.ok ? { ok: true, value: { ...plan.value, guard, nowMs } } : plan;
    });
    case 'purge': return active === undefined ? undefined : purgeItems(env.store,
      { archive, stages: noStages, now: () => nowMs, busyMs: 2_000 }, [active.id], LIMIT);
  }
}

function recordChainMove(
  chain: Map<ItemId, ItemId>, kind: ChainMove, before: ChainView, after: ChainView,
) {
  if ((kind === 'patch' || kind === 'supersede') && before.active !== undefined) {
    const prior = new Set(before.items.map(note => note.id));
    const proposal = after.items.find(note => note.state === 'candidate' && !prior.has(note.id));
    if (proposal !== undefined) chain.set(proposal.id, before.active.id);
  }
  const states = new Map(after.items.map(note => [note.id, note.state]));
  const present = new Set([...states.keys(), ...after.buried]);
  for (const [child, parent] of chain) {
    if (!present.has(child) || !present.has(parent) ||
      (states.get(child) === 'candidate' && states.get(parent) !== 'active')) chain.delete(child);
  }
}

function assertOneActivePerChain(view: ChainView, chain: ReadonlyMap<ItemId, ItemId>, step: string) {
  const active = view.items.filter(note => note.state === 'active');
  for (const item of active) {
    const connected = new Set([item.id]);
    for (let pass = 0; pass < chain.size; pass += 1) {
      for (const [child, parent] of chain) {
        if (!connected.has(child) && !connected.has(parent)) continue;
        connected.add(child);
        connected.add(parent);
      }
    }
    expect(active.filter(note => connected.has(note.id)).map(note => note.id), step).toEqual([item.id]);
  }
}

it('keeps at most one active note per expected chain across fixed orders of all chain operations', () => {
  const refusals = new Set(['CURATION_PINNED', 'CURATION_TRANSITION', 'CURATION_LIMIT', 'CURATION_EVIDENCE']);
  const prefixes: readonly (readonly ChainMove[])[] = [
    ['supersede', 'patch', 'accept', 'restore'],
    ['patch', 'retire', 'accept'],
    ['supersede', 'drop', 'restore'],
  ];
  const coverage = { activated: 0, exchanged: 0, restored: 0 };
  for (let seed = 1; seed <= 12; seed += 1) {
    const env = fixture();
    let random = seed;
    const order = [...chainMoves, ...chainMoves];
    for (let at = order.length - 1; at >= 1; at -= 1) {
      random = (Math.imul(random, 1_664_525) + 1_013_904_223) >>> 0;
      const pick = random % (at + 1);
      const first = order[at];
      const second = order[pick];
      if (first !== undefined && second !== undefined) [order[at], order[pick]] = [second, first];
    }
    const prefix = prefixes[(seed - 1) % prefixes.length] ?? [];
    const chain = new Map<ItemId, ItemId>();
    const events = new Set<keyof typeof coverage>();
    let before = chainView(env);
    for (const [step, kind] of [...prefix, ...order].entries()) {
      const result = runChainMove(env, kind, step, before);
      if (result !== undefined && !result.ok) expect(refusals.has(result.error.code), result.error.code).toBe(true);
      const after = chainView(env);
      recordChainMove(chain, kind, before, after);
      assertOneActivePerChain(after, chain, `Order ${seed}, step ${step}: ${kind}`);
      if ((kind === 'accept' || kind === 'keep') && before.candidate !== undefined &&
        after.items.some(note => note.id === before.candidate?.id && note.state === 'active')) {
        events.add('activated');
        const displaced = chain.get(before.candidate.id);
        if (displaced === before.active?.id && after.items.some(note => note.id === displaced && note.state === 'deprecated')) {
          events.add('exchanged');
        }
      }
      if (kind === 'restore' && after.items.some(note => note.id === before.restoreId && note.state === 'active')) {
        events.add('restored');
      }
      before = after;
    }
    for (const event of events) coverage[event] += 1;
  }
  for (const [event, count] of Object.entries(coverage)) expect(count, event).toBeGreaterThan(2);
}, 9_000);

function fillWaiting(env: StoreEnv, withWeak: boolean, pinned = 0) {
  commitItems(env, Array.from({ length: 50 }, (_, index) => {
    const session = sessionId(index + 10);
    const tied = withWeak && index === 3;
    const item = put(`waiting${index}`, 'wish', 'Use a marked box.', {
      state: 'candidate', activeSinceMs: null, createdAtMs: T0 + index, pinned: index < pinned,
      sources: [{ sessionId: session, gone: false }, ...(tied ? [{ sessionId: sessionId(10), gone: false }] : [])],
    });
    return { ...item, evidence: [{ sessionId: session, seq: 1 }, ...(tied ? [{ sessionId: sessionId(10), seq: 1 }] : [])] };
  }));
  return new Map(Array.from({ length: 50 }, (_, index) =>
    [sessionId(index + 10), withWeak && index >= 2 && index <= 4 ? (index === 2 ? 2 : 3) : 1] as const));
}

it('buries the oldest note of the weakest best source when a full list gets an addition', () => {
  const env = fixture();
  const waitingTrust = fillWaiting(env, true);
  const add = { kind: 'add', fields, citations: supersede.citations } as const;

  expect(reply(env, [add], 'aaaaaa', source, { waitingTrust })).toMatchObject({ ok: true });

  expect(notes(env).filter(note => note.state === 'candidate')).toHaveLength(50);
  expect(rawDb(env, db => db.prepare('SELECT item_id, reason FROM graveyard').get())).toMatchObject({
    item_id: itemId('waiting4'), reason: expect.stringMatching(/waiting list/),
  });
});

it('refuses a weak addition when every note of a full list has a class 1 source', () => {
  const env = fixture();
  const waitingTrust = fillWaiting(env, false);
  const add = { kind: 'add', fields, citations: supersede.citations } as const;

  good(reply(env, [add], 'aaaaaa', source, { waitingTrust, trust: 2 }));

  expect(notes(env).some(note => note.fields.title === fields.title)).toBe(false);
  expect(rawDb(env, db => db.prepare('SELECT count(*) AS n FROM graveyard').get())?.n).toBe(0);
});

it('refuses an add when the only free candidate is a proposal from the same reply', () => {
  const env = fixture();
  commitItems(env, [put('second', 'wish', 'Use a square box.')]);
  const waitingTrust = fillWaiting(env, false, 49);
  const retire = { kind: 'retire', itemId: itemId('second'), reason: 'The new note covers it.', citations: supersede.citations } as const;
  const add = { kind: 'add', fields: { ...fields, title: 'A flat choice' }, citations: supersede.citations } as const;

  good(reply(env, [supersede, retire, add], 'aaaaaa', source, { waitingTrust }));

  expect(notes(env).find(note => note.replaces === original)).toMatchObject({ state: 'candidate' });
  expect(notes(env).some(note => note.fields.title === add.fields.title)).toBe(false);
  expect(rawDb(env, db => db.prepare('SELECT state FROM items WHERE id = ?').get(retire.itemId))?.state).toBe('retired');
  expect(rawDb(env, db => db.prepare("SELECT count(*) AS n FROM ops WHERE op = 'candidate-full'").get())?.n).toBe(1);
});

it('leaves a changed candidate in place and refuses an exchange proposal with its linked retire', () => {
  const env = fixture();
  commitItems(env, [put('second', 'wish', 'Use a square box.')]);
  const waitingTrust = fillWaiting(env, false, 49);
  const change = { kind: 'reinforce', itemId: itemId('waiting49'), citations: supersede.citations } as const;
  const retire = { kind: 'retire', itemId: itemId('second'), reason: 'The new note covers it.', citations: supersede.citations } as const;

  good(reply(env, [change, supersede, retire], 'aaaaaa', source, { waitingTrust }));

  expect(notes(env).find(note => note.id === change.itemId)).toMatchObject({ state: 'candidate', look: 'ready' });
  expect(notes(env).some(note => note.replaces === original)).toBe(false);
  expect(notes(env).find(note => note.id === retire.itemId)?.state).toBe('active');
});

it('asks for archive classes only once a new note needs a full waiting list', () => {
  const env = fixture();
  const calls: Array<readonly SessionId[]> = [];
  const onFull = (ids: readonly SessionId[]) => calls.push(ids);
  const add = { kind: 'add', fields, citations: supersede.citations } as const;
  good(reply(env, [add], 'aaaaaa', source, { onFull }));
  expect(calls).toHaveLength(0);
  const waiting = notes(env).find(note => note.state === 'candidate');
  expect(waiting).toBeDefined();
  if (waiting === undefined) return;
  good(mutate(env, 'retire', waiting.id));
  fillWaiting(env, false);

  expect(reply(env, [add], 'bbbbbb', source, { onFull })).toMatchObject({ ok: false, error: { code: 'CURATION_CANDIDATE_FULL' } });
  expect(calls[0]).toHaveLength(50);
});
