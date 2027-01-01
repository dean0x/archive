import { err, ok, parseProjectId } from '@internal/contract';
import type { ProjectId, Result } from '@internal/contract';
import { CONTEXT_FRAME, MAX_CONTEXT_CHARS, MAX_INDEX_LINES } from './render.js';
import { ITEM_TYPES, parseItemId } from './schema.js';
import type { ItemFields, ItemId } from './schema.js';
import { parseBody, parseLine, parseTitle, parseWhy } from './text.js';

// The small files that the hook path reads without the store (amendment R-3). They are pure data: this module does
// no I/O. Every file is strict JSON with an exact key set, a format version and a byte cap. A file that fails a
// check is `UNTRUSTED_FILE`, and the reader treats it as absent.

/** The rendered index that the loader injects at the start of a session. */
export const INDEX_FILE = 'index.json';
/** The last start of the worker, so that hooks do not start a worker more than once in a short window. */
export const HINT_FILE = 'spawn-hint.json';
/** A pending forget is recorded in the store. This file tells the hooks, which read no store. */
export const MARKER_FILE = 'forget-pending.json';
/** The files that curation writes for the hook path, in the order that a purge removes them. */
export const HOOK_FILES: readonly string[] = Object.freeze([INDEX_FILE, HINT_FILE, MARKER_FILE]);

const FORMAT_VERSION = 1;
export const INDEX_VERSION = 3;
export const INDEX_MAX_BYTES = 256 * 1024;
const LEGACY_CONTEXT_CHARS = 4_400;
const LEGACY_INDEX_LINES = 30;
const INDEX_V2_MAX_BYTES = 192 * 1024;
export const HINT_MAX_BYTES = 256;
export const MARKER_MAX_BYTES = 256;
/** A hook starts the worker at most once in this window. The worker applies the long window of AC-8 itself. */
export const HINT_WINDOW_MS = 60_000;
/**
 * The window while the forget marker is present. A forget that cannot finish keeps the marker, and a worker cannot
 * clear it. A short window lets a worker that can finish the forget start soon, and it caps the start rate of the
 * hooks at one per window, whatever the number of events.
 */
export const MARKER_WINDOW_MS = 5_000;

/** A file that this module writes through a temporary name. A crash can leave one behind, and the purge removes it. */
const TRANSIENT_NAME = /^(?:index|spawn-hint|forget-pending)\.json\.[0-9a-f]{16}\.tmp$/;

export const isTransientName = (name: string): boolean => TRANSIENT_NAME.test(name);

/** True for every name that curation writes for the hook path, including a temporary name. */
export const isHookFileName = (name: string): boolean => HOOK_FILES.includes(name) || isTransientName(name);

const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u;
const LONE_SURROGATE = /\p{Surrogate}/u;

/** The index that a worker or a command rendered, with the identity that it was built for. */
interface IndexBase {
  readonly project: ProjectId;
  /** The install generation of the store at the render. */
  readonly generation: number;
  /** The store revision at the render. */
  readonly revision: number;
  /** The frame and the index lines. Never empty. */
  readonly text: string;
}

export interface ActiveNote extends ItemFields {
  readonly id: ItemId;
}

type DetailedIndexVersion = 2 | typeof INDEX_VERSION;

export type IndexFile = (IndexBase & { readonly v: 1 }) | (IndexBase & {
  readonly v: DetailedIndexVersion;
  readonly items: readonly ActiveNote[];
});

export interface SpawnHint {
  /** The wall-clock time of the last start, in milliseconds. */
  readonly startedMs: number;
  /** The published archive cursor at that start. */
  readonly cursor: number;
}

const untrusted = err('UNTRUSTED_FILE');

const encoder = new TextEncoder();

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The context text of an index file: framed, within the caps, with no control character but the line break. */
function isContext(text: unknown, current: boolean): text is string {
  if (typeof text !== 'string' || !text.startsWith(CONTEXT_FRAME) || text.length === CONTEXT_FRAME.length) return false;
  if (CONTROL_EXCEPT_NEWLINE.test(text) || LONE_SURROGATE.test(text)) return false;
  const maxChars = current ? MAX_CONTEXT_CHARS : LEGACY_CONTEXT_CHARS;
  const maxLines = current ? MAX_INDEX_LINES : LEGACY_INDEX_LINES;
  return Array.from(text).length <= maxChars && text.slice(CONTEXT_FRAME.length).split('\n').length <= maxLines;
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function parseObject(bytes: Uint8Array, maxBytes: number, keys?: readonly string[]): Record<string, unknown> | undefined {
  if (bytes.length === 0 || bytes.length > maxBytes) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return undefined;
  }
  const data = fields(value);
  return data !== undefined && (keys === undefined || exactKeys(data, keys)) ? data : undefined;
}

const INDEX_KEYS = ['generation', 'project', 'revision', 'text', 'v'] as const;
const INDEX_ITEMS_KEYS = [...INDEX_KEYS, 'items'] as const;
const ITEM_KEYS = ['id', 'title', 'body', 'why'] as const;

type IndexDetail = Pick<ActiveNote, 'id' | 'title' | 'body' | 'why'>;

/** The short line and type already occur in the context, in the same order as the details. */
export function encodeIndexFile(file: IndexBase & { readonly items: readonly IndexDetail[] }): Result<Uint8Array> {
  const bytes = encoder.encode(JSON.stringify({
    v: INDEX_VERSION, project: file.project, generation: file.generation, revision: file.revision, text: file.text,
    items: file.items.map(({ id, title, body, why }) => ({ id, title, body, why })),
  }));
  return parseIndexFile(bytes).ok ? ok(bytes) : untrusted;
}

type IndexLine = Pick<ActiveNote, 'type' | 'line'>;
type IndexEnvelope = (IndexBase & { readonly v: 1 }) | (IndexBase & {
  readonly v: DetailedIndexVersion;
  readonly lines: readonly IndexLine[];
  readonly details: readonly unknown[];
});

function parseIndexLine(text: string, v: DetailedIndexVersion): IndexLine | undefined {
  const type = ITEM_TYPES.find(name => (v === INDEX_VERSION || name !== 'wish') && text.startsWith(`${name}: `));
  if (type === undefined) return undefined;
  const line = parseLine(text.slice(type.length + 2));
  return line.ok ? { type, line: line.value } : undefined;
}

function parseIndexEnvelope(bytes: Uint8Array): Result<IndexEnvelope> {
  const data = parseObject(bytes, INDEX_MAX_BYTES);
  if (data === undefined || (data.v !== 1 && data.v !== 2 && data.v !== INDEX_VERSION) ||
      !exactKeys(data, data.v === 1 ? INDEX_KEYS : INDEX_ITEMS_KEYS)) return untrusted;
  if (data.v === 1 && bytes.length > 32 * 1024) return untrusted;
  if (data.v === 2 && bytes.length > INDEX_V2_MAX_BYTES) return untrusted;
  const project = parseProjectId(data.project);
  if (!project.ok || !isCount(data.generation) || !isCount(data.revision) ||
      !isContext(data.text, data.v === INDEX_VERSION)) return untrusted;
  const base = { project: project.value, generation: data.generation, revision: data.revision, text: data.text };
  if (data.v === 1) return ok({ ...base, v: 1 });
  const textLines = data.text.slice(CONTEXT_FRAME.length).split('\n');
  if (!Array.isArray(data.items) || data.items.length !== textLines.length) return untrusted;
  const lines: IndexLine[] = [];
  for (const text of textLines) {
    const line = parseIndexLine(text, data.v);
    if (line === undefined) return untrusted;
    lines.push(line);
  }
  return ok({ ...base, v: data.v, lines, details: data.items });
}

/** Check the index envelope and short text. The hook does not use the full notes. */
export function parseIndexText(bytes: Uint8Array): Result<Pick<IndexBase, 'project' | 'text'>> {
  const parsed = parseIndexEnvelope(bytes);
  return parsed.ok ? ok({ project: parsed.value.project, text: parsed.value.text }) : parsed;
}

function parseIndexItem(raw: unknown, line: IndexLine): ActiveNote | undefined {
  const row = fields(raw);
  if (row === undefined || !exactKeys(row, ITEM_KEYS)) return undefined;
  const id = parseItemId(row.id);
  const title = parseTitle(row.title);
  const body = parseBody(row.body);
  const why = parseWhy(row.why);
  if (!id.ok || !title.ok || !body.ok || !why.ok) return undefined;
  return { ...line, id: id.value, title: title.value, body: body.value, why: why.value };
}

/** Parse both formats. Version 1 has short context but no full notes. */
export function parseIndexFile(bytes: Uint8Array): Result<IndexFile> {
  const parsed = parseIndexEnvelope(bytes);
  if (!parsed.ok) return parsed;
  if (parsed.value.v === 1) return ok(parsed.value);
  const { lines, details, ...base } = parsed.value;
  const items: ActiveNote[] = [];
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const item = parseIndexItem(details[index], line);
    if (item === undefined || seen.has(item.id)) return untrusted;
    seen.add(item.id);
    items.push(item);
  }
  return ok({ ...base, items });
}

const HINT_KEYS = ['cursor', 'startedMs', 'v'] as const;

export function encodeHint(hint: SpawnHint): Result<Uint8Array> {
  if (!isCount(hint.startedMs) || !isCount(hint.cursor)) return untrusted;
  return ok(encoder.encode(JSON.stringify({ v: FORMAT_VERSION, startedMs: hint.startedMs, cursor: hint.cursor })));
}

export function parseHint(bytes: Uint8Array): Result<SpawnHint> {
  const data = parseObject(bytes, HINT_MAX_BYTES, HINT_KEYS);
  if (data === undefined || data.v !== FORMAT_VERSION || !isCount(data.startedMs) || !isCount(data.cursor)) return untrusted;
  return ok(Object.freeze({ startedMs: data.startedMs, cursor: data.cursor }));
}

const MARKER_KEYS = ['v'] as const;

export const encodeMarker = (): Uint8Array => encoder.encode(JSON.stringify({ v: FORMAT_VERSION }));

/** A marker that does not parse is no marker: only a well-formed file lets a hook skip the window. */
export function parseMarker(bytes: Uint8Array): Result<true> {
  const data = parseObject(bytes, MARKER_MAX_BYTES, MARKER_KEYS);
  return data !== undefined && data.v === FORMAT_VERSION ? ok(true) : untrusted;
}
