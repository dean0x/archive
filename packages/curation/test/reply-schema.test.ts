import { describe, expect, it } from 'vitest';
import { REPLY_SCHEMA } from '../src/core/reply-schema.js';
import { DELTA_KINDS, parseDelta } from '../src/core/schema.js';
import type { CuratorDelta } from '../src/core/schema.js';

type Node = Readonly<Record<string, unknown>>;

// The keywords of the form. The package has no JSON schema validator, so this file checks them by hand.
const KEYWORDS: ReadonlySet<string> = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'const', 'enum', 'minLength', 'description',
]);

function fitsObject(schema: Node, value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const properties = schema.properties as Readonly<Record<string, Node>>;
  const required = (schema.required ?? []) as readonly string[];
  if (!required.every(key => Object.hasOwn(value, key))) return false;
  return Object.entries(value).every(([key, item]) => {
    const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
    return property === undefined ? schema.additionalProperties !== false : fits(property, item);
  });
}

/** True when `value` has the form of `schema`. A keyword that this check does not know is an error. */
function fits(schema: Node, value: unknown): boolean {
  const unknown = Object.keys(schema).filter(key => !KEYWORDS.has(key));
  if (unknown.length > 0) throw new Error(`No check for ${unknown.join()}`);
  if (schema.anyOf !== undefined) return (schema.anyOf as readonly Node[]).some(option => fits(option, value));
  if (schema.const !== undefined && value !== schema.const) return false;
  if (schema.enum !== undefined && !(schema.enum as readonly unknown[]).includes(value)) return false;
  switch (schema.type) {
    case 'string': return typeof value === 'string' && value.length >= ((schema.minLength as number | undefined) ?? 0);
    case 'array': return Array.isArray(value) && value.every(item => fits(schema.items as Node, item));
    case 'object': return fitsObject(schema, value);
    default: throw new Error(`No check for the type ${String(schema.type)}`);
  }
}

const passesForm = (value: unknown): boolean => fits(REPLY_SCHEMA as Node, value);
const formOf = (note: unknown): boolean => passesForm({ deltas: [note] });

const cite = '00000000-0000-4000-8000-000000000001#1';
const fields = { type: 'lesson', title: 'Use real stores', line: 'Use a real store.', body: 'A mock hides faults.', why: 'A mock passed.' };
const target = { itemId: 'use-real-abc123def456', citations: [cite] };
/** One note of each kind with every key that it can have. */
const NOTES: Readonly<Record<CuratorDelta['kind'], Readonly<Record<string, unknown>>>> = {
  add: { kind: 'add', citations: [cite], fields },
  reinforce: { kind: 'reinforce', ...target },
  patch: { kind: 'patch', ...target, fields: { line: 'A new line.' } },
  supersede: { kind: 'supersede', ...target, fields },
  retire: { kind: 'retire', ...target, reason: 'It is stale.' },
  applied: { kind: 'applied', ...target, reason: 'The rule applied.' },
  contradicted: { kind: 'contradicted', ...target, reason: 'The user chose the other way.' },
};
const optional = (kind: string, key: string): boolean => (kind === 'applied' || kind === 'contradicted') && key === 'reason';

/** Each copy of `value` in which one text, at any depth, is empty. */
function emptied(value: unknown): readonly unknown[] {
  if (typeof value === 'string') return [''];
  if (Array.isArray(value)) return value.flatMap((item, index) => emptied(item).map(changed => value.with(index, changed)));
  return Object.entries(value as Node).flatMap(([key, item]) => emptied(item).map(changed => ({ ...(value as Node), [key]: changed })));
}

/** Each copy of `record` with one of its keys left out. */
const without = (record: Node): readonly (readonly [string, Node])[] =>
  Object.keys(record).map(key => [key, Object.fromEntries(Object.entries(record).filter(([name]) => name !== key))]);

describe('the form of the answer and the strict check agree', () => {
  it.each(DELTA_KINDS)('a %s note passes both', kind => {
    expect(formOf(NOTES[kind])).toBe(true);
    expect(parseDelta(NOTES[kind])).toMatchObject({ ok: true });
  });

  it.each(['applied', 'contradicted'] as const)('a %s note with no reason passes both', kind => {
    const note = { kind, ...target };

    expect(formOf(note)).toBe(true);
    expect(parseDelta(note)).toMatchObject({ ok: true });
  });

  it.each(['wish', 'decision', 'pitfall', 'lesson'])('an item of the type %s passes both', type => {
    const note = { ...NOTES.add, fields: { ...fields, type } };

    expect(formOf(note)).toBe(true);
    expect(parseDelta(note)).toMatchObject({ ok: true });
  });

  it.each(DELTA_KINDS)('both refuse a %s note with an empty text, a missing key or an extra key', kind => {
    const note = NOTES[kind];
    const broken: unknown[] = [
      ...emptied(note),
      ...without(note).filter(([key]) => !optional(kind, key)).map(([, rest]) => rest),
      { ...note, extra: 'x' },
    ];

    for (const bad of broken) {
      expect(formOf(bad), JSON.stringify(bad)).toBe(false);
      expect(parseDelta(bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
  });

  it('both refuse an item with a missing, extra or unknown field', () => {
    const items = [
      ...without(fields).map(([, rest]) => rest), { ...fields, extra: 'x' }, { ...fields, type: 'rule' },
    ];
    const broken = [
      ...items.map(bad => ({ ...NOTES.add, fields: bad })),
      { ...NOTES.patch, fields: { type: 'lesson' } },
      { ...NOTES.patch, fields: { extra: 'x' } },
    ];

    for (const bad of broken) {
      expect(formOf(bad), JSON.stringify(bad)).toBe(false);
      expect(parseDelta(bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
  });

  it('an empty body fails the form', () => {
    expect(formOf({ ...NOTES.add, fields: { ...fields, body: '' } })).toBe(false);
  });

  it('takes one object with the list of notes and no other key', () => {
    expect(passesForm({ deltas: [] })).toBe(true);
    expect([passesForm({}), passesForm([]), passesForm({ deltas: [], extra: 1 }), passesForm({ deltas: {} })])
      .toEqual([false, false, false, false]);
  });

  // A form that is refused can lose the whole answer. These limits belong to the check of each note.
  it.each([
    ['a long title', { ...NOTES.add, fields: { ...fields, title: 't'.repeat(81) } }],
    ['a line that starts with a command word', { ...NOTES.add, fields: { ...fields, line: 'Find the cause first.' } }],
    ['a body with a file name', { ...NOTES.add, fields: { ...fields, body: 'The port is in config.json now.' } }],
    ['a citation of the wrong form', { ...NOTES.add, citations: ['x'] }],
    ['an empty list of citations', { ...NOTES.add, citations: [] }],
    ['a patch with no field', { ...NOTES.patch, fields: {} }],
  ])('leaves %s to the strict check', (_title, note) => {
    expect(formOf(note)).toBe(true);
    expect(parseDelta(note)).toMatchObject({ ok: false });
  });

  it('sets no limit on the number of notes', () => {
    expect(passesForm({ deltas: Array.from({ length: 4 }, () => NOTES.reinforce) })).toBe(true);
  });

  it('cannot be changed at any depth', () => {
    const open: unknown[] = [];
    const visit = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return;
      if (!Object.isFrozen(value)) open.push(value);
      Object.values(value).forEach(visit);
    };
    visit(REPLY_SCHEMA);

    expect(open).toEqual([]);
  });
});
