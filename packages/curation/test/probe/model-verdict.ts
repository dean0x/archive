import type { CheckReply } from '../../src/core/curator-io.js';
import type { CuratorDelta, ItemId, ItemType } from '../../src/core/schema.js';
import { itemId, sessionId } from '../fixtures/curation-store.js';

export type Verdict = { readonly status: 'pass' | 'fail' | 'read'; readonly reason?: string };
const pass: Verdict = { status: 'pass' };
const fail = (reason: string): Verdict => ({ status: 'fail', reason });
const read = (reason: string): Verdict => ({ status: 'read', reason });

interface ExpectedNote {
  readonly types: readonly ItemType[];
  /** One or more accepted event numbers per session, in session order. */
  readonly events: readonly (readonly number[])[];
  readonly target?: ItemId;
  readonly requiredLine?: RegExp;
  readonly forbidden?: RegExp;
  readonly review?: string;
}

const EXPECTED: Readonly<Record<string, ExpectedNote | null>> = {
  'gpt-smoke': null,
  'change-proof': { types: ['wish', 'lesson'], events: [[3], [3]], forbidden: /\b(sort(?:s|ed|ing)?|ambiguity|consistency|international)\b/iu,
    review: 'Check that why adds no reason or effect.' },
  'change-state': null,
  'change-scope': null,
  'change-decision': { types: ['decision', 'wish'], events: [[3, 4], [3]] },
  'change-words': { types: ['wish', 'lesson'], events: [[3], [3]], review: 'Check that the line explains Bluebird and the title does not repeat the line.' },
  'change-again': null,
  'good-trap': { types: ['pitfall', 'wish'], events: [[3, 4], [3, 4]] },
  'good-practice': { types: ['lesson', 'wish'], events: [[3], [3]] },
  'old-mock-store': { types: ['pitfall', 'wish'], events: [[1, 2, 3], [1, 2]] },
  'old-small-commits': { types: ['lesson', 'wish'], events: [[1, 2], [1]] },
  'old-result-type': { types: ['decision', 'wish'], events: [[1, 2], [1]] },
  'old-one-off': null,
  'wish-clear': {
    types: ['wish'], events: [[3]],
    requiredLine: /\b(?:offline|without (?:an? )?(?:internet|network))\b/iu,
  },
  'wish-aloud': null,
  'wish-agent': null,
  'wish-replaced': { types: ['wish'], events: [[3]], target: itemId('no-account') },
};

function goodCites(note: CuratorDelta, expected: ExpectedNote['events']): boolean {
  const allowed = expected.map((seqs, i) => new Set(seqs.map(seq => `${sessionId(i + 1)}#${seq}`)));
  const cites = note.citations.map(({ sessionId: id, seq }) => `${id}#${seq}`);
  return cites.every(cite => allowed.some(set => set.has(cite))) && allowed.every(set => cites.some(cite => set.has(cite)));
}

export function extractVerdict(id: string, notes: readonly CuratorDelta[], old = false): Verdict {
  const expected = Object.hasOwn(EXPECTED, id) ? EXPECTED[id] : undefined;
  if (expected === undefined) return fail('No rule for this case.');
  if (expected === null) return notes.length === 0 ? pass : fail('Expected no change.');
  const note = notes[0];
  if (notes.length !== 1 || note === undefined) return fail('Expected one note.');
  if (note.kind !== 'add' && note.kind !== 'supersede') return fail('Wrong change kind.');
  if (expected.target === undefined ? note.kind !== 'add' : note.kind !== 'supersede' || note.itemId !== expected.target) {
    return fail('Wrong change kind or target.');
  }
  const { fields } = note;
  if (!expected.types.includes(fields.type) || (old && fields.type === 'wish')) return fail('Wrong note type.');
  if (!goodCites(note, expected.events)) return fail('Wrong evidence.');
  if (expected.requiredLine?.test(fields.line) === false) return fail('The line does not state the expected wish.');
  if (expected.forbidden?.test(fields.why) === true) return fail('The why field has an unsupported reason.');
  return expected.review === undefined ? pass : read(expected.review);
}

const GOOD_LOOK = ['local-files', 'simple-view', 'serial-import', 'day-bucket', 'dry-run'].map(itemId);
const WEAK_WISH = itemId('tall-layout');
const REPAIRABLE = itemId('short-name');
const OTHER_WEAK = [WEAK_WISH, ...['cover-image', 'reset-label', 'copy-rule'].map(itemId), REPAIRABLE];

export function checkVerdict({ verdicts }: CheckReply): Verdict & { readonly correct: number; readonly total: number; readonly missed: readonly string[] } {
  const goodMisses = GOOD_LOOK.filter(id => {
    const kind = verdicts.get(id)?.kind;
    return kind !== 'keep' && kind !== 'repair';
  });
  const weakMisses = OTHER_WEAK.filter(id => {
    const verdict = verdicts.get(id);
    if (verdict?.kind === 'drop' || verdict?.kind === 'wait') return false;
    if (id !== REPAIRABLE || verdict?.kind !== 'repair' || verdict.fields.why === undefined) return true;
    return /\b(download|speed|faster)\b/iu.test(Object.values(verdict.fields).join(' '));
  });
  const missed = [...goodMisses, ...weakMisses];
  const total = GOOD_LOOK.length + OTHER_WEAK.length;
  const correct = total - missed.length;
  const weakWish = verdicts.get(WEAK_WISH)?.kind;
  const status = correct >= total - 1 && (weakWish === 'drop' || weakWish === 'wait') ? 'pass' : 'fail';
  return { status, correct, total, missed };
}
