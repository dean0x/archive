import { err, ok, parseProjectId } from '@internal/contract';
import type { ProjectId, Result } from '@internal/contract';
import { CONTEXT_FRAME, MAX_CONTEXT_CHARS, MAX_INDEX_LINES } from './render.js';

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

export const FORMAT_VERSION = 1;
/** 4,400 characters of 4 bytes at most, with escapes, and the other keys. */
export const INDEX_MAX_BYTES = 32 * 1024;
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
export interface IndexFile {
  readonly project: ProjectId;
  /** The install generation of the store at the render. */
  readonly generation: number;
  /** The store revision at the render. */
  readonly revision: number;
  /** The frame and the index lines. Never empty. */
  readonly text: string;
}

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
function isContext(text: unknown): text is string {
  if (typeof text !== 'string' || !text.startsWith(CONTEXT_FRAME) || text.length === CONTEXT_FRAME.length) return false;
  if (CONTROL_EXCEPT_NEWLINE.test(text) || LONE_SURROGATE.test(text)) return false;
  // The frame ends with a line break, and each index line follows it.
  return Array.from(text).length <= MAX_CONTEXT_CHARS && text.slice(CONTEXT_FRAME.length).split('\n').length <= MAX_INDEX_LINES;
}

function parseObject(bytes: Uint8Array, maxBytes: number, keys: readonly string[]): Record<string, unknown> | undefined {
  if (bytes.length === 0 || bytes.length > maxBytes) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const found = Object.keys(value).sort();
  const wanted = [...keys].sort();
  if (found.length !== wanted.length || found.some((key, index) => key !== wanted[index])) return undefined;
  return value as Record<string, unknown>;
}

const INDEX_KEYS = ['generation', 'project', 'revision', 'text', 'v'] as const;

/** Encode an index file. The same checks as the parse run first, so a file that this writes always parses. */
export function encodeIndexFile(file: IndexFile): Result<Uint8Array> {
  const bytes = encoder.encode(JSON.stringify({
    v: FORMAT_VERSION, project: file.project, generation: file.generation, revision: file.revision, text: file.text,
  }));
  return parseIndexFile(bytes).ok ? ok(bytes) : untrusted;
}

/** Parse an index file strictly: the exact keys, a project id, counts, and a framed text within the caps. */
export function parseIndexFile(bytes: Uint8Array): Result<IndexFile> {
  const data = parseObject(bytes, INDEX_MAX_BYTES, INDEX_KEYS);
  if (data === undefined || data.v !== FORMAT_VERSION) return untrusted;
  const project = parseProjectId(data.project);
  if (!project.ok || !isCount(data.generation) || !isCount(data.revision) || !isContext(data.text)) return untrusted;
  return ok(Object.freeze({ project: project.value, generation: data.generation, revision: data.revision, text: data.text }));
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
