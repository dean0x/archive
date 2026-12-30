// The reasons why an answer of the curator, or one note of it, was refused. A reason is a fixed name and at most one
// fixed field name. It never holds a value or a part of the answer, so the call log and the reports can show it.

/** Each check and its plain words. */
export const CHECKS = Object.freeze({
  'answer-size': 'the answer is too long',
  'answer-encoding': 'the answer is not valid UTF-8',
  'answer-envelope': 'the model program gave no answer text',
  'answer-retries': 'the model gave no answer in the requested form',
  'answer-tool': 'the model used a tool',
  'answer-model': 'the answer is not from the model that was asked',
  'answer-json': 'the answer holds no complete JSON object',
  'answer-objects': 'the answer holds more than one JSON object',
  'answer-shape': 'the answer is not a list of notes',
  'note-count': 'there are more than three notes',
  'note-linked': 'the note belongs to a note that was left out',
  'note-shape': 'the note has a missing, wrong or extra field',
  'note-kind': 'this change is not permitted in a review',
  'note-unknown': 'the note names an item that was not sent',
  'citation-form': 'a citation has the wrong form',
  'citation-unknown': 'a citation names an event that was not sent',
  'text-empty': 'the text is empty or is not text',
  'text-length': 'the text is too long',
  'text-characters': 'the text holds a character that is not permitted',
  'text-code': 'the text holds code marks',
  'text-link': 'the text holds a web address or a file name with a dot',
  'text-command': 'a line starts like a shell command',
  'text-instruction': 'the text looks like an instruction to a model',
  'text-secret': 'the text holds a possible secret',
  'rule-evidence': 'the evidence is too weak for this change',
  'rule-older': 'the evidence is older than the note',
  'rule-unseen': 'the review did not send the messages of the note',
  'rule-pinned': 'the item is pinned',
  'rule-state': 'the state of the item does not permit this change',
  'rule-limit': 'the item has too many sources',
  'rule-full': 'there is no place for a new candidate',
} as const);
export type Check = keyof typeof CHECKS;

export const REFUSAL_FIELDS = Object.freeze([
  'kind', 'itemId', 'citations', 'fields', 'type', 'title', 'line', 'body', 'why', 'reason',
] as const);
export type RefusalField = (typeof REFUSAL_FIELDS)[number];

export interface Refusal {
  readonly check: Check;
  readonly field?: RefusalField;
}

/** The notes of one answer that were left out, or the reason why the whole answer was refused. */
export interface Refusals {
  /** How many notes were left out. Zero when the answer had no readable note. */
  readonly leftOut: number;
  /** The reasons, in the order of the notes. At most `MAX_REASONS`. */
  readonly reasons: readonly Refusal[];
}

export const MAX_REASONS = 10;

export function refusal(check: Check, field?: RefusalField): Refusal {
  return field === undefined ? { check } : { check, field };
}

/** Read one reason from untrusted JSON. Any other name or key gives `undefined`. */
export function parseRefusal(input: unknown): Refusal | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const { check, field, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof check !== 'string' || !Object.hasOwn(CHECKS, check)) return undefined;
  if (field === undefined) return { check: check as Check };
  const known = REFUSAL_FIELDS.find(name => name === field);
  return known === undefined ? undefined : { check: check as Check, field: known };
}

/** The reasons in plain words, without repeats. */
export function describeRefusals(reasons: readonly Refusal[]): readonly string[] {
  return [...new Set(reasons.map(({ check, field }) => field === undefined ? CHECKS[check] : `${field}: ${CHECKS[check]}`))];
}
