import { ok, parseCitation } from '@internal/contract';
import type { Citation } from '@internal/contract';
import { curationErr } from './errors.js';
import type { CurationResult } from './errors.js';
import { parseBody, parseLine, parseReason, parseTitle, parseWhy } from './text.js';

export const ITEM_TYPES = Object.freeze(['decision', 'pitfall', 'lesson'] as const);
export type ItemType = (typeof ITEM_TYPES)[number];

declare const itemIdBrand: unique symbol;
export type ItemId = string & { readonly [itemIdBrand]: true };

export type ItemFields = {
  readonly type: ItemType;
  readonly title: string;
  readonly line: string;
  readonly body: string;
  readonly why: string;
};
export type ItemPatch = Readonly<Partial<Omit<ItemFields, 'type'>>>;

type EvidenceFields = { readonly citations: readonly Citation[] };
type TargetFields = EvidenceFields & { readonly itemId: ItemId };
export type CuratorDelta =
  | (EvidenceFields & { readonly kind: 'add'; readonly fields: ItemFields })
  | (TargetFields & { readonly kind: 'reinforce' })
  | (TargetFields & { readonly kind: 'patch'; readonly fields: ItemPatch })
  | (TargetFields & { readonly kind: 'supersede'; readonly fields: ItemFields })
  | (TargetFields & { readonly kind: 'retire'; readonly reason: string })
  | (TargetFields & { readonly kind: 'applied' | 'contradicted'; readonly reason?: string });

const TRUSTED_KEYS: ReadonlySet<string> = new Set([
  'state', 'id', 'sessionId', 'sessionIds', 'sourceSessionIds', 'sources', 'sourcesGone', 'createdAt',
  'updatedAt', 'createdAtMs', 'updatedAtMs', 'activatedAtMs', 'lastUsedAtMs', 'timestamp', 'pinned',
  'pin', 'count', 'useCount', 'contradictionCount', 'contradictions', 'revision', 'generation', 'agent',
  'activeSinceMs', 'promotedAtMs', 'retiredAtMs', 'evidence', 'deleted', 'gone', 'projectId',
]);
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const CONTENT = { title: parseTitle, line: parseLine, body: parseBody, why: parseWhy } as const;
const FIELD_KEYS = ['type', ...Object.keys(CONTENT)];
const DELTA_KEYS = ['kind', 'itemId', 'fields', 'citations', 'reason'];
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SUFFIX_LENGTH = 12;
const SUFFIX = /^[a-z0-9]{12}$/;
const MAX_DELTAS = 3;
// No response within the stdout cap can hold more citations of the shortest archive form.
export const MAX_DELTA_CITATIONS = Math.floor(65_536 / 40);

function isItemId(input: unknown): input is ItemId {
  return typeof input === 'string' && input.length >= 14 && input.length <= 77 &&
    input.at(-SUFFIX_LENGTH - 1) === '-' && SLUG.test(input.slice(0, -SUFFIX_LENGTH - 1)) &&
    SUFFIX.test(input.slice(-SUFFIX_LENGTH));
}

export function parseItemId(input: unknown): CurationResult<ItemId> {
  return isItemId(input) ? ok(input) : curationErr('CURATION_SCHEMA');
}

export function generateItemId(slug: unknown, randomSuffix: () => string): CurationResult<ItemId> {
  if (typeof slug !== 'string' || !SLUG.test(slug)) return curationErr('CURATION_SCHEMA');
  try {
    const suffix = randomSuffix();
    if (typeof suffix !== 'string' || !SUFFIX.test(suffix)) return curationErr('CURATION_SCHEMA');
    return parseItemId(`${slug}-${suffix}`);
  } catch {
    return curationErr('CURATION_SCHEMA');
  }
}

function ownData(input: object, key: PropertyKey): PropertyDescriptor | undefined {
  if (!Object.hasOwn(input, key)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor : undefined;
}

function readObject(input: unknown, allowed: readonly string[]): ReadonlyMap<string, unknown> | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  try {
    const prototype: unknown = Object.getPrototypeOf(input);
    if (prototype !== null && prototype !== Object.prototype) return undefined;
    const keys = Reflect.ownKeys(input);
    if (keys.length > allowed.length) return undefined;
    const fields = new Map<string, unknown>();
    for (const key of keys) {
      if (typeof key !== 'string' || TRUSTED_KEYS.has(key) || PROTOTYPE_KEYS.has(key) || !allowed.includes(key)) {
        return undefined;
      }
      const descriptor = ownData(input, key);
      if (!descriptor?.enumerable) return undefined;
      fields.set(key, descriptor.value);
    }
    return fields;
  } catch {
    return undefined;
  }
}

function readArray(input: unknown, cap: number): CurationResult<readonly unknown[]> {
  try {
    if (!Array.isArray(input)) return curationErr('CURATION_SCHEMA');
    const length: unknown = ownData(input, 'length')?.value;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
      return curationErr('CURATION_SCHEMA');
    }
    if (length > cap) return curationErr('CURATION_LIMIT');
    if (Reflect.ownKeys(input).length !== length + 1) return curationErr('CURATION_SCHEMA');
    const values: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = ownData(input, index);
      if (!descriptor?.enumerable) return curationErr('CURATION_SCHEMA');
      values.push(descriptor.value);
    }
    return ok(values);
  } catch {
    return curationErr('CURATION_SCHEMA');
  }
}

function parseContent(input: ReadonlyMap<string, unknown>): CurationResult<ItemPatch> {
  const content: { -readonly [Key in keyof ItemPatch]: ItemPatch[Key] } = {};
  for (const key of ['title', 'line', 'body', 'why'] as const) {
    if (!input.has(key)) continue;
    const checked = CONTENT[key](input.get(key));
    if (!checked.ok) return checked;
    content[key] = checked.value;
  }
  return ok(content);
}

function isItemType(input: unknown): input is ItemType {
  return ITEM_TYPES.some(type => type === input);
}

export function parseItemFields(input: unknown): CurationResult<ItemFields> {
  const record = readObject(input, FIELD_KEYS);
  if (!record) return curationErr('CURATION_SCHEMA');
  const type = record.get('type');
  if (!isItemType(type) || record.size !== FIELD_KEYS.length) return curationErr('CURATION_SCHEMA');
  const content = parseContent(record);
  if (!content.ok) return content;
  const { title, line, body, why } = content.value;
  if (title === undefined || line === undefined || body === undefined || why === undefined) {
    return curationErr('CURATION_SCHEMA');
  }
  return ok({ type, title, line, body, why });
}

export function parseItemPatch(input: unknown): CurationResult<ItemPatch> {
  const record = readObject(input, Object.keys(CONTENT));
  return record?.size ? parseContent(record) : curationErr('CURATION_SCHEMA');
}

function parseCitations(input: unknown): CurationResult<readonly Citation[]> {
  const list = readArray(input, MAX_DELTA_CITATIONS);
  if (!list.ok) return list;
  if (list.value.length === 0) return curationErr('CURATION_SCHEMA');
  const citations: Citation[] = [];
  for (const value of list.value) {
    const parsed = parseCitation(value);
    if (!parsed.ok) return curationErr('CURATION_SCHEMA');
    citations.push(parsed.value);
  }
  return ok(citations);
}

function parseDelta(input: unknown): CurationResult<CuratorDelta> {
  const record = readObject(input, DELTA_KEYS);
  if (!record) return curationErr('CURATION_SCHEMA');
  const kind = record.get('kind');
  const rawFields = record.get('fields');
  const rawReason = record.get('reason');
  const citations = parseCitations(record.get('citations'));
  if (!citations.ok) return citations;
  const sources = { citations: citations.value };
  if (kind === 'add' && record.size === 3 && record.has('fields')) {
    const fields = parseItemFields(rawFields);
    return fields.ok ? ok({ kind, fields: fields.value, ...sources }) : fields;
  }
  const id = parseItemId(record.get('itemId'));
  if (!id.ok) return id;
  const target = { itemId: id.value, ...sources };
  switch (kind) {
    case 'reinforce':
      return record.size === 3 ? ok({ kind, ...target }) : curationErr('CURATION_SCHEMA');
    case 'patch': {
      if (record.size !== 4 || !record.has('fields')) return curationErr('CURATION_SCHEMA');
      const fields = parseItemPatch(rawFields);
      return fields.ok ? ok({ kind, fields: fields.value, ...target }) : fields;
    }
    case 'supersede': {
      if (record.size !== 4 || !record.has('fields')) return curationErr('CURATION_SCHEMA');
      const fields = parseItemFields(rawFields);
      return fields.ok ? ok({ kind, fields: fields.value, ...target }) : fields;
    }
    case 'retire': {
      if (record.size !== 4 || !record.has('reason')) return curationErr('CURATION_SCHEMA');
      const reason = parseReason(rawReason);
      return reason.ok ? ok({ kind, reason: reason.value, ...target }) : reason;
    }
    case 'applied':
    case 'contradicted': {
      if (record.has('fields')) return curationErr('CURATION_SCHEMA');
      if (!record.has('reason')) return ok({ kind, ...target });
      const reason = parseReason(rawReason);
      return reason.ok ? ok({ kind, reason: reason.value, ...target }) : reason;
    }
    default:
      return curationErr('CURATION_SCHEMA');
  }
}

/** The reply of the model: one object with the key `deltas` and no other key, so an error envelope never passes. */
export function parseDeltaSet(input: unknown): CurationResult<readonly CuratorDelta[]> {
  const record = readObject(input, ['deltas']);
  return record?.size === 1 ? parseDeltas(record.get('deltas')) : curationErr('CURATION_SCHEMA');
}

export function parseDeltas(input: unknown): CurationResult<readonly CuratorDelta[]> {
  const list = readArray(input, MAX_DELTAS);
  if (!list.ok) return list;
  const deltas: CuratorDelta[] = [];
  for (const value of list.value) {
    const delta = parseDelta(value);
    if (!delta.ok) return delta;
    deltas.push(delta.value);
  }
  return ok(deltas);
}
