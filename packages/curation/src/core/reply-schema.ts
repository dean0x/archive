import { CONTENT_KEYS, DELTA_KINDS, ITEM_TYPES } from './schema.js';
import type { CuratorDelta, DeltaKey } from './schema.js';

// The JSON schema of the answer, for a `claude` that can force the form of an answer. It states the shape only: one
// form for each kind of note, its keys, no other key and no empty text. It sets no upper length, no count and no
// citation pattern. A refused form can lose the whole answer, and the strict check does these for each note alone.
// Two hints name the text rules that a small model breaks most. They refuse nothing.

type Form = Readonly<Record<string, unknown>>;
type Keys = Readonly<Partial<Record<DeltaKey, Form>>>;

const TEXT: Form = Object.freeze({ type: 'string', minLength: 1 });

const listOf = (items: Form): Form => Object.freeze({ type: 'array', items });

const objectOf = (properties: Readonly<Record<string, Form>>, required: readonly string[]): Form => Object.freeze({
  type: 'object', properties: Object.freeze(properties), ...(required.length === 0 ? {} : { required: Object.freeze(required) }),
  additionalProperties: false,
});

const hinted = (description: string): Form => Object.freeze({ ...TEXT, description });
const NO_COMMAND = hinted('The first word is never find, make, go, git or another shell command.');
const HINTS: Readonly<Partial<Record<(typeof CONTENT_KEYS)[number], Form>>> = {
  title: NO_COMMAND, line: NO_COMMAND, body: hinted('No web address and no file name with a dot.'),
};
const CONTENT: Readonly<Record<string, Form>> = Object.fromEntries(CONTENT_KEYS.map(key => [key, HINTS[key] ?? TEXT]));
const ITEM = objectOf(
  { type: Object.freeze({ type: 'string', enum: ITEM_TYPES }), ...CONTENT }, Object.freeze(['type', ...CONTENT_KEYS]),
);
// A patch holds any of the text fields. The strict check refuses a patch that holds none.
const PATCH = objectOf(CONTENT, []);

/** The keys of each kind beside `kind` and `citations`. The type check asks for a form of each kind. */
const KINDS: Readonly<Record<CuratorDelta['kind'], { readonly required: Keys; readonly optional?: Keys }>> = {
  add: { required: { fields: ITEM } },
  reinforce: { required: { itemId: TEXT } },
  patch: { required: { itemId: TEXT, fields: PATCH } },
  supersede: { required: { itemId: TEXT, fields: ITEM } },
  retire: { required: { itemId: TEXT, reason: TEXT } },
  applied: { required: { itemId: TEXT }, optional: { reason: TEXT } },
  contradicted: { required: { itemId: TEXT }, optional: { reason: TEXT } },
};

function noteForm(kind: CuratorDelta['kind']): Form {
  const { required, optional } = KINDS[kind];
  const needed: Keys = { kind: Object.freeze({ type: 'string', const: kind }), citations: listOf(TEXT), ...required };
  return objectOf({ ...needed, ...optional }, Object.keys(needed));
}

export const REPLY_SCHEMA: Form = objectOf(
  { deltas: listOf(Object.freeze({ anyOf: Object.freeze(DELTA_KINDS.map(noteForm)) })) }, ['deltas'],
);
