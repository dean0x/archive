import type { RunMode } from './curator-io.js';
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

// Some services take a form only when each key of an object is in `required`. For them an optional key is needed and
// can be null. The reader of such an answer takes these nulls out again, so the strict check sees the same answer.

const NULL: Form = Object.freeze({ type: 'null' });

interface Parts {
  readonly anyOf?: readonly Form[];
  readonly items?: Form;
  readonly properties?: Readonly<Record<string, Form>>;
  readonly required?: readonly string[];
}

/** The same form with each key of each object needed. A key that was optional can be null. */
function strictForm(form: Form): Form {
  const { anyOf, items, properties, required = [] } = form as Parts;
  if (anyOf !== undefined) return Object.freeze({ ...form, anyOf: Object.freeze(anyOf.map(strictForm)) });
  if (items !== undefined) return Object.freeze({ ...form, items: strictForm(items) });
  if (properties === undefined) return form;
  const needed = Object.fromEntries(Object.entries(properties).map(([key, value]) => [
    key, required.includes(key) ? strictForm(value) : Object.freeze({ anyOf: Object.freeze([strictForm(value), NULL]) }),
  ]));
  return objectOf(needed, Object.keys(needed));
}

const answerForm = (answer: string, extra: Readonly<Record<string, Form>> = {}): Form => {
  const fields = { id: TEXT, answer: Object.freeze({ type: 'string', const: answer }), ...extra };
  return objectOf(fields, Object.keys(fields));
};
const CHECK_SCHEMA: Form = objectOf({ answers: listOf(Object.freeze({ anyOf: Object.freeze([
  answerForm('keep'), answerForm('wait'), answerForm('repair', { fields: PATCH }),
  answerForm('drop', { question: Object.freeze({ type: 'integer', enum: Object.freeze([1, 2, 3, 4]) }) }),
]) })) }, ['answers']);

export const STRICT_REPLY_SCHEMA: Form = strictForm(REPLY_SCHEMA);
const STRICT_CHECK_SCHEMA = strictForm(CHECK_SCHEMA);

export const replySchemaOf = (mode: RunMode): Form => mode === 'check' ? CHECK_SCHEMA : REPLY_SCHEMA;
export const strictReplySchemaOf = (mode: RunMode): Form => mode === 'check' ? STRICT_CHECK_SCHEMA : STRICT_REPLY_SCHEMA;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Select the form by its discriminator. */
const branchFor = (forms: readonly Form[], value: unknown): Form | undefined => forms.find(form => {
  if (!isRecord(value)) return false;
  const { properties } = form as Parts;
  return ['kind', 'answer'].some(key => properties?.[key]?.const !== undefined && properties[key]?.const === value[key]);
});

/**
 * The answer with no null at a key that `form` holds as optional. Each other null stays, so the strict check refuses
 * it. It goes only as deep as the form.
 */
export function withoutOptionalNulls(value: unknown, form: Form = REPLY_SCHEMA): unknown {
  const { anyOf, items, properties, required = [] } = form as Parts;
  if (anyOf !== undefined) {
    const branch = branchFor(anyOf, value);
    return branch === undefined ? value : withoutOptionalNulls(value, branch);
  }
  if (items !== undefined) return Array.isArray(value) ? value.map(item => withoutOptionalNulls(item, items)) : value;
  if (properties === undefined || !isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if (!Object.hasOwn(properties, key)) return [[key, item]];
    if (item === null && !required.includes(key)) return [];
    return [[key, withoutOptionalNulls(item, properties[key] as Form)]];
  }));
}
