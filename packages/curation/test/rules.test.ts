import { parseCitation, parseSessionId } from '@internal/contract';
import type { AgentId, Citation, SessionId } from '@internal/contract';
import { describe, expect, test } from 'vitest';
import type { CurationResult } from '../src/core/errors.js';
import {
  applyCuratorDelta, applyUserAction, checkTransition, linksOf, maintainItem, markSourceGone, withinCaps,
} from '../src/core/rules.js';
import type {
  BatchEvidence, CuratorContext, EventFacts, ItemCounts, ItemState, RuleItem, SessionFacts, SourceLink,
} from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import type { CuratorDelta, ItemFields, ItemType } from '../src/core/schema.js';

const day = 86_400_000;
const fields: ItemFields = {
  type: 'decision', title: 'Local data', line: 'Use local data.', body: 'Keep a copy.', why: 'It saves time.',
};
const counts: ItemCounts = { active: { wish: 0, decision:1, pitfall: 0, lesson: 0 }, candidates: 1 };
const states: readonly ItemState[] = ['candidate', 'active', 'deprecated', 'retired', 'promoted'];
const allowed = new Set([
  'candidate:active', 'candidate:retired', 'active:deprecated', 'active:retired', 'active:promoted',
  'deprecated:active', 'deprecated:retired', 'retired:active',
]);

function value<T>(result: CurationResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function session(index: number): SessionId {
  const parsed = parseSessionId(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  if (!parsed.ok) throw new Error(parsed.error.code);
  return parsed.value;
}

function citation(index: number, seq = 1): Citation {
  const parsed = parseCitation(`${session(index)}#${seq}`);
  if (!parsed.ok) throw new Error(parsed.error.code);
  return parsed.value;
}

const first = citation(1);
const second = citation(2);
const id = value(parseItemId('local-data-a1b2c3d4e5f6'));
const newItemId = value(parseItemId('keep-data-s1t2u3v4w5x6'));
const mainUser = { kind: 'user', agent: 'main', trust: 1, mark: 'typed', atMs: 0 } as const;
const assistant = { kind: 'assistant', agent: 'main', trust: 1, mark: null, atMs: 0 } as const;
const subUser = { ...mainUser, agent: 'sub:fixture' as `sub:${AgentId}` } as const;
const deleted = { deleted: true } as const;

/** A session of Claude Code is its own group. */
const claudeSession = (index: number): readonly [SessionId, SessionFacts] =>
  [session(index), { claude: true, trust: 1, group: session(index) }];
/** A session of another agent, in the group of session `group`. */
const otherSession = (index: number, trust: 1 | 2 | 3 = 2, group = index): readonly [SessionId, SessionFacts] =>
  [session(index), { claude: false, trust, group: session(group) }];
const claudeSessions = new Map(Array.from({ length: 30 }, (_, index) => claudeSession(index + 1)));
const noSignals = { lastUsedAtMs: null, contradictionSessions: [], sessions: claudeSessions };

function batch(...events: readonly (readonly [Citation, BatchEvidence])[]) {
  return new Map(events.map(([c, event]) => [`${c.sessionId}#${c.seq}`, event]));
}

function item(state: ItemState, overrides: Partial<RuleItem> = {}): RuleItem {
  return {
    id, state, fields, pinned: false, createdAtMs: 0, activeSinceMs: state === 'candidate' ? null : 0,
    sources: [{ sessionId: first.sessionId, gone: false }, { sessionId: second.sessionId, gone: false }],
    ...overrides,
  };
}

function apply(delta: CuratorDelta, current: RuleItem | null, sent = batch([first, mainUser], [second, assistant]),
  inventory = counts, more: Partial<CuratorContext> = {}) {
  return applyCuratorDelta(delta, current, {
    mode: 'extract', batch: sent, counts: inventory, newItemId, nowMs: day, sessions: claudeSessions, links: [],
    contradicting: [], ...more,
  });
}

function error(code: string) {
  return { ok: false, error: { code } };
}

const add = { kind: 'add', fields, citations: [first, second] } as const;
const changes = [
  { kind: 'reinforce', itemId: id, citations: [first] },
  { kind: 'patch', itemId: id, fields: { title: 'New title' }, citations: [first] },
  { kind: 'supersede', itemId: id, fields, citations: [first] },
] as const;

describe('item transitions and evidence', () => {
  test.each(states.flatMap(from => states.map(to => [from, to] as const)))('%s to %s follows the table', (from, to) => {
    expect(checkTransition(from, to)).toMatchObject(allowed.has(`${from}:${to}`)
      ? { ok: true } : error('CURATION_TRANSITION'));
  });

  test('sets ready only with distinct live sessions and a bound main user', () => {
    expect(apply(add, null)).toMatchObject({ ok: true, value: { item: { state: 'candidate', look: 'ready' } } });
    const same = citation(1, 2);
    expect(apply({ ...add, citations: [first, same] }, null, batch([first, mainUser], [same, assistant])))
      .toMatchObject({ ok: true, value: { item: { state: 'candidate', look: 'none' } } });
    expect(apply(add, null, batch([first, subUser], [second, assistant])))
      .toMatchObject({ ok: true, value: { item: { state: 'candidate', look: 'none' } } });
    expect(apply(add, null, batch([first, mainUser], [citation(2, 2), assistant])))
      .toMatchObject(error('CURATION_EVIDENCE'));
  });

  test.each(changes)('$kind on an active item needs a bound main user', delta => {
    expect(apply(delta, item('active'), batch([first, assistant]))).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(delta, item('active'), batch([first, subUser]))).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(delta, item('active'))).toMatchObject({ ok: true });
  });

  test('refuses a change to an active item when the only evidence is a summary', () => {
    expect(apply(changes[1], item('active'), batch([first, { ...assistant, kind: 'summary' }])))
      .toMatchObject(error('CURATION_EVIDENCE'));
  });

  test('reinforcement sets ready with a second live session', () => {
    const pending = value(apply({ ...add, citations: [second] }, null)).item;
    expect(apply({ kind: 'reinforce', itemId: pending.id, citations: [first] }, pending))
      .toMatchObject({ ok: true, value: { item: { state: 'candidate', look: 'ready' } } });
  });

  test('keeps assistant evidence in a candidate until the user accepts it', () => {
    const pending = value(apply(add, null, batch([first, assistant], [second, assistant]))).item;
    expect(pending.state).toBe('candidate');
    expect(applyUserAction(pending, 'accept', counts, day)).toMatchObject({ ok: true, value: { state: 'active' } });
  });

  test.each([changes[1], changes[2], { kind: 'retire', itemId: id, reason: 'Use another option.', citations: [first] }] as const)(
    'refuses curator $kind for a pinned item', delta => {
      expect(apply(delta, item('active', { pinned: true }))).toMatchObject(error('CURATION_PINNED'));
    },
  );

  test.each([[changes[1], 'ready'], [changes[2], 'none']] as const)(
    '$kind leaves the active note and sets the look of its candidate to %s', (delta, look) => {
      const original = item('active');
      expect(apply(delta, original)).toMatchObject({
        ok: true, value: { item: original, replacement: { id: newItemId, state: 'candidate', look, replaces: id } },
      });
    },
  );
});

describe('item caps', () => {
  test('allows 40 active items with ten of each kind, but not an eleventh wish', () => {
    const active = { wish: 10, decision: 10, pitfall: 10, lesson: 10 };

    expect(withinCaps({ active, candidates: 0 })).toBe(true);
    expect(withinCaps({ active: { ...active, wish: 11 }, candidates: 0 })).toBe(false);
  });
  test.each([
    { active: { wish: 0, decision:10, pitfall: 10, lesson: 10 }, candidates: 0 },
    { active: { wish: 0, decision:10, pitfall: 0, lesson: 0 }, candidates: 0 },
  ])('keeps an automatic addition a candidate at active counts $active', inventory => {
    expect(apply(add, null, undefined, inventory)).toMatchObject({
      ok: true, value: { item: { state: 'candidate', activeSinceMs: null } },
    });
  });

  test('keeps new evidence on a candidate when automatic activation has no place', () => {
    const pending = value(apply({ ...add, citations: [second] }, null)).item;
    const inventory = { ...counts, active: { wish: 0, decision:10, pitfall: 0, lesson: 0 }, candidates: 50 };
    expect(apply({ kind: 'reinforce', itemId: pending.id, citations: [first] }, pending, undefined, inventory)).toMatchObject({
      ok: true, value: { item: { state: 'candidate', sources: [expect.objectContaining({ sessionId: second.sessionId }),
        expect.objectContaining({ sessionId: first.sessionId })] } },
    });
  });

  test('refuses user accept and restore when the active places are full', () => {
    const inventory = { ...counts, active: { wish: 0, decision:10, pitfall: 0, lesson: 0 } };
    expect(applyUserAction(item('candidate'), 'accept', inventory, day)).toMatchObject(error('CURATION_LIMIT'));
    expect(applyUserAction(item('retired'), 'restore', inventory, day)).toMatchObject(error('CURATION_LIMIT'));
  });

  test('refuses a new candidate with its own code when the candidate places are full', () => {
    const inventory = { ...counts, candidates: 50 };
    expect(apply({ ...add, citations: [first] }, null, undefined, inventory)).toMatchObject(error('CURATION_CANDIDATE_FULL'));
  });

  test('refuses a new session at twenty source sessions but accepts a repeat', () => {
    const current = item('active', { sources: Array.from({ length: 20 }, (_, index) => ({
      sessionId: session(index + 1), gone: index === 19,
    })) });
    const extra = citation(21);
    expect(apply({ ...changes[0], citations: [extra] }, current, batch([extra, mainUser])))
      .toMatchObject(error('CURATION_LIMIT'));
    expect(apply(changes[0], current)).toMatchObject({ ok: true, value: { item: { sources: current.sources } } });
    expect(current.sources).toHaveLength(20);
  });
});

describe('item maintenance and retention', () => {
  test('expires a candidate at sixty days from creation', () => {
    const pending = item('candidate');
    expect(maintainItem(pending, 60 * day - 1, noSignals)).toMatchObject({ ok: true, value: { state: 'candidate' } });
    expect(maintainItem(pending, 60 * day, noSignals)).toMatchObject({ ok: true, value: { state: 'retired' } });
  });

  test('retires only an unpinned item at two distinct live contradictions', () => {
    const active = item('active');
    const one = { ...noSignals, contradictionSessions: [first.sessionId, first.sessionId] };
    const two = { ...noSignals, contradictionSessions: [first.sessionId, second.sessionId] };
    expect(maintainItem(active, day, one)).toMatchObject({ ok: true, value: { state: 'active' } });
    expect(maintainItem(active, day, two)).toMatchObject({ ok: true, value: { state: 'retired' } });
    expect(maintainItem({ ...active, pinned: true }, day, two)).toMatchObject({ ok: true, value: { state: 'active' } });
  });

  test('uses only age and last use for ninety-day decay', () => {
    const active = value(apply(changes[0], item('active'))).item;
    expect(maintainItem(active, 90 * day - 1, noSignals)).toMatchObject({ ok: true, value: { state: 'active' } });
    expect(maintainItem(active, 90 * day, noSignals)).toMatchObject({ ok: true, value: { state: 'retired' } });
    const recentUse = { ...noSignals, lastUsedAtMs: 10 * day };
    expect(maintainItem(active, 90 * day, recentUse)).toMatchObject({ ok: true, value: { state: 'active' } });
    expect(maintainItem(active, 100 * day, recentUse)).toMatchObject({ ok: true, value: { state: 'retired' } });
    expect(maintainItem({ ...active, pinned: true }, 90 * day, noSignals))
      .toMatchObject({ ok: true, value: { state: 'active' } });
  });

  test('marks sources gone and expires only a fully orphaned candidate', () => {
    const pending = item('candidate');
    const partial = value(markSourceGone(pending, first.sessionId));
    expect(partial).toMatchObject({ state: 'candidate', sources: [{ gone: true }, { gone: false }] });
    expect(markSourceGone(partial, second.sessionId)).toMatchObject({ ok: true, value: { state: 'retired' } });
    const active = value(markSourceGone(item('active'), first.sessionId));
    expect(markSourceGone(active, second.sessionId)).toMatchObject({ ok: true, value: { state: 'active' } });
    expect(pending.sources[0]?.gone).toBe(false);
  });

  test('does not count deleted or gone sources as contradictions', () => {
    const active = value(markSourceGone(item('active'), first.sessionId));
    const signal = { kind: 'contradicted', itemId: id, citations: [first] } as const;
    expect(apply(signal, item('active'), batch([first, deleted]))).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(signal, active)).toMatchObject(error('CURATION_EVIDENCE'));
    expect(maintainItem(active, day, { ...noSignals, contradictionSessions: [first.sessionId, second.sessionId] }))
      .toMatchObject({ ok: true, value: { state: 'active' } });
  });
});

test('counts distinct contradiction sessions even when a source repeats', () => {
  const source = { sessionId: first.sessionId, gone: false };
  const active = item('active', { sources: [source, source] });
  expect(maintainItem(active, day, { ...noSignals, contradictionSessions: [first.sessionId] }))
    .toMatchObject({ ok: true, value: { state: 'active' } });
});

describe('withinCaps', () => {
  const at = (active: Partial<Record<ItemType, number>>, candidates = 0): ItemCounts => ({
    active: { wish: 0, decision:0, pitfall: 0, lesson: 0, ...active }, candidates,
  });

  test('accepts the caps and refuses one more of each kind', () => {
    expect(withinCaps(at({ wish: 0, decision:10, pitfall: 10, lesson: 10 }, 50))).toBe(true);
    expect(withinCaps(at({ wish: 0, decision:11 }))).toBe(false);
    expect(withinCaps(at({ wish: 0, decision:10, pitfall: 10, lesson: 10 }, 51))).toBe(false);
    expect(withinCaps(at({ wish: 0, decision:10, pitfall: 10, lesson: 9 }, 0))).toBe(true);
  });

  test('refuses a count that is negative or not a whole number', () => {
    expect(withinCaps(at({ lesson: -1 }))).toBe(false);
    expect(withinCaps(at({}, 1.5))).toBe(false);
    expect(withinCaps(at({ pitfall: Number.NaN }))).toBe(false);
  });
});

// ---- what can support or change a note ----

/** A user event of another session, with the class of the session, the mark of the prompt and its time. */
const said = (mark: EventFacts['mark'], trust: 1 | 2 | 3 = 1, atMs: number | null = 0) =>
  ({ kind: 'user', agent: 'main', trust, mark, atMs }) as const;
type Said = ReturnType<typeof said>;

/** A pack with one event for each named session, at seq 1. */
const pack = (...events: readonly (readonly [number, BatchEvidence])[]) =>
  batch(...events.map(([index, event]) => [citation(index), event] as const));

const citing = (...sessions: readonly number[]) => sessions.map(index => citation(index));
const addOf = (...sessions: readonly number[]) => ({ kind: 'add', fields, citations: citing(...sessions) }) as const;
const world = (...sessions: readonly (readonly [SessionId, SessionFacts])[]) => new Map(sessions);
const linkTo = (index: number, facts: Said | null, seq = 9): SourceLink => ({ ...citation(index, seq), facts });
const sourcesOf = (...sessions: readonly number[]) => sessions.map(index => ({ sessionId: session(index), gone: false }));
const none: ItemCounts = { active: { wish: 0, decision:1, pitfall: 0, lesson: 0 }, candidates: 0 };

const patch = (...sessions: readonly number[]) =>
  ({ kind: 'patch', itemId: id, fields: { title: 'New title' }, citations: citing(...sessions) }) as const;
const replace = (...sessions: readonly number[]) =>
  ({ kind: 'supersede', itemId: id, fields, citations: citing(...sessions) }) as const;
const retire = (...sessions: readonly number[]) =>
  ({ kind: 'retire', itemId: id, reason: 'Use another option.', citations: citing(...sessions) }) as const;
const contradict = (...sessions: readonly number[]) =>
  ({ kind: 'contradicted', itemId: id, reason: 'The opposite.', citations: citing(...sessions) }) as const;
const reinforce = (...sessions: readonly number[]) =>
  ({ kind: 'reinforce', itemId: id, citations: citing(...sessions) }) as const;

const lookOf = (result: ReturnType<typeof apply>) => value(result).item.look;

describe('a class 3 pack', () => {
  const weak = pack([1, said('typed', 3)], [2, said('typed', 3)]);
  const sessions = world(otherSession(1, 3), otherSession(2, 3));

  test('adds a candidate and no active note', () => {
    expect(lookOf(apply(addOf(1, 2), null, weak, none, { sessions }))).toBe('none');
  });

  test.each([reinforce(1), patch(1), replace(1), retire(1), contradict(1), { ...contradict(1), kind: 'applied' as const }])(
    'can not $kind a note', delta => {
      expect(apply(delta, item('active'), weak, counts, { sessions })).toMatchObject(error('CURATION_EVIDENCE'));
      expect(apply(delta, item('candidate'), weak, counts, { sessions })).toMatchObject(error('CURATION_EVIDENCE'));
    },
  );
});

describe('what makes a note ready', () => {
  test('a wish needs one typed message of class 1 or two strong sources', () => {
    const wish = { ...addOf(1), fields: { ...fields, type: 'wish' as const } };
    expect(lookOf(apply(wish, null, pack([1, said('typed')])))).toBe('ready');
    expect(lookOf(apply(wish, null, pack([1, said('later', 2)]), none,
      { sessions: world(otherSession(1)) }))).toBe('none');
    expect(lookOf(apply({ ...wish, citations: citing(1, 2) }, null, pack([1, said('later', 2)], [2, said('later', 2)]),
      none, { sessions: world(otherSession(1), otherSession(2)) }))).toBe('ready');
  });

  test('only a new event can set a waiting note ready again', () => {
    const wish = item('candidate', { fields: { ...fields, type: 'wish' }, look: 'wait' });
    const links = [linkTo(1, said('typed'), 1)];
    expect(lookOf(apply(reinforce(1), wish, pack([1, said('typed')]), counts, { links }))).toBe('wait');
    expect(lookOf(apply(reinforce(2), wish, pack([2, said('typed')]), counts, { links }))).toBe('ready');
  });
  test('first messages of five sessions activate nothing, and later messages of two sessions do', () => {
    const sessions = world(...[1, 2, 3, 4, 5].map(index => otherSession(index)));
    const firsts = pack(...[1, 2, 3, 4, 5].map(index => [index, said('first', 2)] as const));
    const laters = pack([1, said('later', 2)], [2, said('later', 2)]);

    expect(lookOf(apply(addOf(1, 2, 3, 4, 5), null, firsts, none, { sessions }))).toBe('none');
    expect(lookOf(apply(addOf(1, 2), null, laters, none, { sessions }))).toBe('ready');
  });

  test('a typed message does not activate with a second source of first messages only', () => {
    const sessions = world(claudeSession(1), otherSession(2));
    const current = item('candidate', { sources: sourcesOf(2) });
    const sent = pack([1, said('typed')]);

    expect(lookOf(apply(reinforce(1), current, sent, counts, { sessions, links: [linkTo(2, said('first', 2))] }))).toBe('none');
    expect(lookOf(apply(reinforce(1), current, sent, counts, { sessions, links: [linkTo(2, said('later', 2))] }))).toBe('ready');
    expect(lookOf(apply(reinforce(1), current, sent, counts, { sessions, links: [linkTo(2, null)] }))).toBe('none');
  });

  test('a session of class 1 counts beside a typed message, whatever its stored rows say', () => {
    const current = item('candidate', { sources: sourcesOf(2) });
    expect(lookOf(apply(reinforce(1), current, pack([1, said('typed')]), counts))).toBe('ready');
  });

  test('typed in class 2 counts as later', () => {
    const sessions = world(claudeSession(1), otherSession(2));
    const current = item('candidate', { sources: sourcesOf(1) });

    expect(lookOf(apply(reinforce(2), current, pack([2, said('typed', 2)]), counts, { sessions }))).toBe('none');
    expect(lookOf(apply(addOf(2, 3), null, pack([2, said('typed', 2)], [3, said('typed', 2)]), none,
      { sessions: world(otherSession(2), otherSession(3)) }))).toBe('ready');
  });

  test('two sessions of one copy group are one source', () => {
    const copies = world(otherSession(1, 2, 1), otherSession(2, 2, 1));
    const laters = pack([1, said('later', 2)], [2, said('later', 2)]);
    const typedCopies = world(otherSession(1, 1, 1), otherSession(2, 1, 1));
    const typed = pack([1, said('typed')], [2, said('typed')]);

    expect(lookOf(apply(addOf(1, 2), null, laters, none, { sessions: copies }))).toBe('none');
    expect(lookOf(apply(addOf(1, 2), null, typed, none, { sessions: typedCopies }))).toBe('none');
  });

  test('two sessions of Claude Code are two sources, also in one group, and a session and its copy are one', () => {
    const typed = pack([1, said('typed')], [2, said('typed')]);
    const oneGroup = world(claudeSession(1), [session(2), { claude: true, trust: 1, group: session(1) }],
      otherSession(3, 2, 1));
    const current = item('candidate', { sources: sourcesOf(3) });
    const links = [linkTo(3, said('later', 2))];

    expect(lookOf(apply(addOf(1, 2), null, typed, none, { sessions: oneGroup }))).toBe('ready');
    expect(lookOf(apply(reinforce(1), current, typed, counts, { sessions: oneGroup, links }))).toBe('none');
  });

  test('a session that can not be read does not count', () => {
    expect(lookOf(apply(addOf(1, 2), null, pack([1, said('typed')], [2, said('typed')]), none,
      { sessions: world(claudeSession(1)) }))).toBe('none');
  });
});

describe('what can change an active note', () => {
  const later = (...indexes: readonly number[]) => pack(...indexes.map(index => [index, said('later', 2)] as const));
  const sessions = world(claudeSession(1), claudeSession(2), otherSession(3), otherSession(4), otherSession(5, 2, 3));

  test.each([patch(3), replace(3), retire(3)])('one later message of one session can not $kind it', delta => {
    expect(apply(delta, item('active'), later(3), counts, { sessions })).toMatchObject(error('CURATION_EVIDENCE'));
  });

  test.each([patch(3, 4), replace(3, 4), retire(3, 4)])('later messages of two sessions can $kind it', delta => {
    expect(apply(delta, item('active'), later(3, 4), counts, { sessions })).toMatchObject({ ok: true });
  });

  test('later messages of two copies can not change it', () => {
    expect(apply(patch(3, 5), item('active'), later(3, 5), counts, { sessions })).toMatchObject(error('CURATION_EVIDENCE'));
  });

  test('a contradiction of class 2 signals only the sessions with a strong prompt', () => {
    const sent = pack([3, said('later', 2)], [4, said('first', 2)]);
    expect(value(apply(contradict(3, 4), item('active'), sent, counts, { sessions })).signalled)
      .toEqual([expect.objectContaining({ sessionId: session(3) })]);
    expect(apply(contradict(4), item('active'), sent, counts, { sessions })).toMatchObject(error('CURATION_EVIDENCE'));
  });

  test('a contradiction of class 1 signals each cited session, as before', () => {
    const sent = pack([1, mainUser], [2, assistant]);
    expect(value(apply(contradict(1, 2), item('active'), sent)).signalled).toHaveLength(2);
  });

  test('retires at two contradictions of two sources, and not at two of copies', () => {
    const copied = item('active', { sources: sourcesOf(3, 5) });
    const two = item('active', { sources: sourcesOf(3, 4) });
    const signals = (of: readonly number[]) => ({ ...noSignals, sessions, contradictionSessions: of.map(session) });

    expect(value(maintainItem(copied, day, signals([3, 5]))).state).toBe('active');
    expect(value(maintainItem(two, day, signals([3, 4]))).state).toBe('retired');
  });
});

describe('older evidence', () => {
  const note = item('active', { sources: sourcesOf(2) });
  const links = [linkTo(2, said('typed', 1, 100))];
  const at = (atMs: number | null) => pack([1, said('typed', 1, atMs)]);

  test.each([patch(1), replace(1), retire(1), contradict(1)])('can not $kind a note with a newer typed message', delta => {
    expect(apply(delta, note, at(50), counts, { links })).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(delta, note, at(null), counts, { links })).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(delta, note, at(100), counts, { links })).toMatchObject({ ok: true });
    expect(apply(delta, note, at(150), counts, { links })).toMatchObject({ ok: true });
  });

  test('holds for a candidate too', () => {
    expect(apply(patch(1), item('candidate', { sources: sourcesOf(2) }), at(50), counts, { links }))
      .toMatchObject(error('CURATION_EVIDENCE'));
  });

  test('takes the newest strong prompt as the time of the change, not a newer answer', () => {
    const sent = batch([first, said('typed', 1, 50)], [citation(1, 2), { ...assistant, atMs: 150 }]);
    expect(apply({ ...patch(), citations: [first, citation(1, 2)] }, note, sent, counts, { links }))
      .toMatchObject(error('CURATION_EVIDENCE'));
  });

  test('takes the newest cited event when no strong prompt is cited', () => {
    const answer = (atMs: number) => pack([1, { ...assistant, atMs }]);
    expect(apply(patch(1), item('candidate', { sources: sourcesOf(2) }), answer(50), counts, { links }))
      .toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(patch(1), item('candidate', { sources: sourcesOf(2) }), answer(150), counts, { links }))
      .toMatchObject({ ok: true });
  });

  test('a newer later message holds back a change of class 2, and not one of class 1', () => {
    const sessions = world(claudeSession(1), claudeSession(2), otherSession(3), otherSession(4), otherSession(5));
    const weakSource = item('active', { sources: sourcesOf(2, 5) });
    const both = [...links, linkTo(5, said('later', 2, 200))];
    const fromTwo = pack([3, said('later', 2, 150)], [4, said('later', 2, 150)]);

    expect(apply(patch(1), weakSource, at(150), counts, { sessions, links: both })).toMatchObject({ ok: true });
    expect(apply(patch(3, 4), weakSource, fromTwo, counts, { sessions, links: both })).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(patch(3, 4), note, fromTwo, counts, { sessions, links })).toMatchObject({ ok: true });
  });

  test('does not apply to a note with no typed source, or to a source that is not live', () => {
    const stale = [linkTo(2, said('typed', 1, 100))];
    expect(apply(patch(1), note, at(50), counts, { links: [linkTo(2, { ...said(null, 1, 100) })] })).toMatchObject({ ok: true });
    expect(apply(patch(1), note, at(50), counts, { links: stale, sessions: world(claudeSession(1)) })).toMatchObject({ ok: true });
  });

  test('takes an estimated time of the note as the oldest', () => {
    expect(apply(patch(1), note, at(50), counts, { links: [linkTo(2, said('typed', 1, null))] })).toMatchObject({ ok: true });
  });

  test('takes no time from a session that contradicts the note', () => {
    const both = item('active', { sources: sourcesOf(2, 3) });
    const stored = [linkTo(2, said('typed', 1, 10)), linkTo(3, said('typed', 1, 100))];
    expect(apply(patch(1), both, at(50), counts, { links: stored })).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(patch(1), both, at(50), counts, { links: stored, contradicting: [session(3)] })).toMatchObject({ ok: true });
  });

  test('does not apply in a review, which has no new evidence', () => {
    const sent = batch([first, said('typed', 1, 50)], [citation(2, 9), said('typed', 1, 100)]);
    expect(apply(patch(1), note, sent, counts, { links, mode: 'review' })).toMatchObject({ ok: true });
  });
});

describe('a review changes only what it saw', () => {
  const note = item('active', { sources: sourcesOf(2) });
  const links = [linkTo(2, null)];
  const outside = pack([1, mainUser]);
  const inside = batch([first, mainUser], [citation(2, 9), mainUser]);

  test.each([patch(1), replace(1), retire(1)])('can not $kind a note with a live source outside the pack', delta => {
    expect(apply(delta, note, outside, counts, { links, mode: 'review' })).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(delta, note, inside, counts, { links, mode: 'review' })).toMatchObject({ ok: true });
  });

  test('can change a note with no live source, as before', () => {
    expect(apply(patch(1), note, outside, counts, { links, mode: 'review', sessions: world(claudeSession(1)) }))
      .toMatchObject({ ok: true });
  });

  test('keeps the rule of two sources', () => {
    const sessions = world(otherSession(2), otherSession(3));
    const sent = batch([citation(2, 9), said('later', 2)], [citation(3), said('later', 2)]);
    expect(apply({ ...patch(), citations: [citation(2, 9)] }, note, sent, counts, { sessions, links, mode: 'review' }))
      .toMatchObject(error('CURATION_EVIDENCE'));
  });
});

describe('the places that a weak pack may take', () => {
  const typed = pack([1, mainUser], [21, mainUser]);
  const weak = pack([1, said('later', 2)], [21, said('later', 2)]);
  const sessions = world(claudeSession(1), otherSession(21));
  const candidates = (n: number): ItemCounts => ({ active: { wish: 0, decision:0, pitfall: 0, lesson: 0 }, candidates: n });
  // The cited session 21 is not among these.
  const full = (n: number) => item('candidate', { sources: sourcesOf(...Array.from({ length: n }, (_, at) => at + 100)) });

  test.each([
    ['class 1', typed, 24, true], ['class 1', typed, 25, true], ['class 1', typed, 49, true], ['class 1', typed, 50, false],
    ['class 2', weak, 24, true], ['class 2', weak, 25, true], ['class 2', weak, 50, false],
  ] as const)('%s adds a candidate at %#', (_, sent, count, fits) => {
    expect(apply(addOf(1), null, sent, candidates(count), { sessions })).toMatchObject(
      fits ? { ok: true } : error('CURATION_CANDIDATE_FULL'),
    );
  });

  test.each([
    ['class 1', typed, 9, true], ['class 1', typed, 10, true], ['class 1', typed, 19, true], ['class 1', typed, 20, false],
    ['class 2', weak, 9, true], ['class 2', weak, 10, false], ['class 2', weak, 20, false],
  ] as const)('%s adds a session to a note %#', (_, sent, count, fits) => {
    expect(apply(reinforce(21), full(count), sent, counts, { sessions })).toMatchObject(
      fits ? { ok: true } : error('CURATION_LIMIT'),
    );
  });

  test('class 2 cites a session that a full note has already', () => {
    expect(apply(reinforce(21), item('candidate', { sources: sourcesOf(21, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11) }), weak, counts,
      { sessions })).toMatchObject({ ok: true });
  });
});

test('a second change of one reply sees the source that the first one added', () => {
  const sessions = world(claudeSession(1), otherSession(2));
  const current = item('candidate', { sources: sourcesOf(1) });
  const links = [linkTo(1, said('typed', 1, 0))];

  const one = value(apply(reinforce(2), current, pack([2, said('later', 2)]), counts, { sessions, links }));
  const after = [...links, ...linksOf(one.evidence)];
  const two = apply(reinforce(1), one.item, pack([1, said('typed')]), counts, { sessions, links: after });

  expect(one.item.state).toBe('candidate');
  expect(lookOf(two)).toBe('ready');
});
