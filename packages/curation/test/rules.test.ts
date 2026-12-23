import { parseCitation, parseSessionId } from '@internal/contract';
import type { AgentId, Citation, SessionId } from '@internal/contract';
import { describe, expect, test } from 'vitest';
import type { CurationResult } from '../src/core/errors.js';
import {
  applyCuratorDelta, applyUserAction, checkTransition, maintainItem, markSourceGone, withinCaps,
} from '../src/core/rules.js';
import type { BatchEvidence, ItemCounts, ItemState, RuleItem } from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import type { CuratorDelta, ItemFields } from '../src/core/schema.js';

const day = 86_400_000;
const fields: ItemFields = {
  type: 'decision', title: 'Local data', line: 'Use local data.', body: 'Keep a copy.', why: 'It saves time.',
};
const counts: ItemCounts = { active: { decision: 1, pitfall: 0, lesson: 0 }, candidates: 1 };
const noSignals = { lastUsedAtMs: null, contradictionSessions: [] };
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
const mainUser = { kind: 'user', agent: 'main' } as const;
const assistant = { kind: 'assistant', agent: 'main' } as const;
const subUser = { kind: 'user', agent: 'sub:fixture' as `sub:${AgentId}` } as const;
const deleted = { deleted: true } as const;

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
  inventory = counts) {
  return applyCuratorDelta(delta, current, { batch: sent, counts: inventory, newItemId, nowMs: day });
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

  test('activates only with distinct live sessions and a bound main user', () => {
    expect(apply(add, null)).toMatchObject({ ok: true, value: { item: { state: 'active' } } });
    const same = citation(1, 2);
    expect(apply({ ...add, citations: [first, same] }, null, batch([first, mainUser], [same, assistant])))
      .toMatchObject({ ok: true, value: { item: { state: 'candidate' } } });
    expect(apply(add, null, batch([first, subUser], [second, assistant])))
      .toMatchObject({ ok: true, value: { item: { state: 'candidate' } } });
    expect(apply(add, null, batch([first, mainUser], [citation(2, 2), assistant])))
      .toMatchObject(error('CURATION_EVIDENCE'));
  });

  test.each(changes)('$kind on an active item needs a bound main user', delta => {
    expect(apply(delta, item('active'), batch([first, assistant]))).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(delta, item('active'), batch([first, subUser]))).toMatchObject(error('CURATION_EVIDENCE'));
    expect(apply(delta, item('active'))).toMatchObject({ ok: true });
  });

  test('refuses a change to an active item when the only evidence is a summary', () => {
    expect(apply(changes[1], item('active'), batch([first, { kind: 'summary', agent: 'main' }])))
      .toMatchObject(error('CURATION_EVIDENCE'));
  });

  test('reinforcement activates a candidate with a second live session', () => {
    const pending = value(apply({ ...add, citations: [second] }, null)).item;
    expect(apply({ kind: 'reinforce', itemId: pending.id, citations: [first] }, pending))
      .toMatchObject({ ok: true, value: { item: { state: 'active' } } });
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

  test('supersede returns the deprecated original and a separate replacement', () => {
    const original = item('active');
    expect(apply(changes[2], original)).toMatchObject({
      ok: true, value: { item: { id, state: 'deprecated' }, replacement: { id: newItemId, state: 'candidate' } },
    });
    expect(original.state).toBe('active');
  });
});

describe('item caps', () => {
  test.each([
    { active: { decision: 10, pitfall: 10, lesson: 10 }, candidates: 0 },
    { active: { decision: 10, pitfall: 0, lesson: 0 }, candidates: 0 },
  ])('keeps an automatic addition a candidate at active counts $active', inventory => {
    expect(apply(add, null, undefined, inventory)).toMatchObject({
      ok: true, value: { item: { state: 'candidate', activeSinceMs: null } },
    });
  });

  test('keeps new evidence on a candidate when automatic activation has no place', () => {
    const pending = value(apply({ ...add, citations: [second] }, null)).item;
    const inventory = { ...counts, active: { decision: 10, pitfall: 0, lesson: 0 }, candidates: 50 };
    expect(apply({ kind: 'reinforce', itemId: pending.id, citations: [first] }, pending, undefined, inventory)).toMatchObject({
      ok: true, value: { item: { state: 'candidate', sources: [expect.objectContaining({ sessionId: second.sessionId }),
        expect.objectContaining({ sessionId: first.sessionId })] } },
    });
  });

  test('refuses user accept and restore when the active places are full', () => {
    const inventory = { ...counts, active: { decision: 10, pitfall: 0, lesson: 0 } };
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
  const at = (active: Partial<Record<'decision' | 'pitfall' | 'lesson', number>>, candidates = 0): ItemCounts => ({
    active: { decision: 0, pitfall: 0, lesson: 0, ...active }, candidates,
  });

  test('accepts the caps and refuses one more of each kind', () => {
    expect(withinCaps(at({ decision: 10, pitfall: 10, lesson: 10 }, 50))).toBe(true);
    expect(withinCaps(at({ decision: 11 }))).toBe(false);
    expect(withinCaps(at({ decision: 10, pitfall: 10, lesson: 10 }, 51))).toBe(false);
    expect(withinCaps(at({ decision: 10, pitfall: 10, lesson: 9 }, 0))).toBe(true);
  });

  test('refuses a count that is negative or not a whole number', () => {
    expect(withinCaps(at({ lesson: -1 }))).toBe(false);
    expect(withinCaps(at({}, 1.5))).toBe(false);
    expect(withinCaps(at({ pitfall: Number.NaN }))).toBe(false);
  });
});
