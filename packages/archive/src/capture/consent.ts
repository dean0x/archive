import { isUtf8 } from 'node:buffer';
import { linkSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { NAMES, err, ok, parseJson, parseSessionId } from '@internal/contract';
import type { ProjectRef, Result, SessionId } from '@internal/contract';
import { createPrivateUnsynced, makePrivateDir, readPrivate, repairPublishedFile, stagingName, unlinkIfPresent } from '../fsx.js';
import { archivePath, guardPath, storePath } from '../guards.js';
import { commonDirOf } from '../project.js';

const MAX_CONSENT_BYTES = 256 * 1024;
const MAX_ID_BYTES = 128;
const ID = /^[A-Za-z0-9_-]{16,128}(?![\s\S])/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const MARKS = archivePath(NAMES.marksDir);

type Fields = Readonly<Record<string, unknown>>;

function record(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function absolute(path: string): boolean {
  return isAbsolute(path) && normalize(path) === path && !CONTROL.test(path);
}

function uniqueKeys(text: string, count: number): boolean {
  // JSON syntax is already checked. Match whole string tokens so values cannot look like keys.
  for (const token of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*(:)?/gu)) {
    if (token[1] !== undefined) count -= 1;
    if (count < 0) return false;
  }
  return count === 0;
}

interface ConsentEntry {
  readonly id: string;
  readonly at: string;
}

function utcTime(value: string): number | undefined {
  if (value.length !== 24) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : undefined;
}

/** A yes belongs to the real Git common folder, not to a checkout or the global switch. */
function consentEntry(p: ProjectRef, path: string): ConsentEntry | null {
  const key = commonDirOf(p);
  if (key === null || typeof path !== 'string' || !absolute(path)) return null;
  const bytes = readPrivate(path, MAX_CONSENT_BYTES);
  if (!bytes.ok || !isUtf8(bytes.value)) return null;
  const text = bytes.value.toString('utf8');
  const parsed = parseJson(text);
  if (!parsed.ok || !record(parsed.value)) return null;
  const file = parsed.value;
  if (!exactKeys(file, ['v', 'all', 'bundle', 'projects']) || file.v !== 1 || typeof file.all !== 'boolean' ||
      typeof file.bundle !== 'string' || file.bundle.length === 0 || CONTROL.test(file.bundle) || !record(file.projects)) return null;
  const projects = Object.entries(file.projects);
  let active: ConsentEntry | null = null;
  for (const [pathKey, row] of projects) {
    if (!absolute(pathKey) || !record(row) || !exactKeys(row, ['state', 'id', 'at']) ||
        (row.state !== 'on' && row.state !== 'off' && row.state !== 'no') ||
        typeof row.id !== 'string' || !ID.test(row.id) || typeof row.at !== 'string') return null;
    const time = utcTime(row.at);
    if (time === undefined) return null;
    if (pathKey === key && row.state === 'on' && time <= Date.now()) active = { id: row.id, at: row.at };
  }
  return uniqueKeys(text, 4 + 4 * projects.length) ? active : null;
}

export type Consent = (ConsentEntry | { readonly id: null; readonly at: null }) & {
  readonly isCurrent: () => boolean;
};

/** An absent path is stand-alone. A present path never falls back to stand-alone. */
export function readConsent(p: ProjectRef, path: string | undefined): Consent | undefined {
  if (path === undefined) return undefined;
  const entry = consentEntry(p, path);
  if (entry === null) return { id: null, at: null, isCurrent: () => false };
  return { ...entry, isCurrent: () => {
    const current = consentEntry(p, path);
    return current?.id === entry.id && current.at === entry.at;
  } };
}

export function hasConsentMark(p: ProjectRef, sessionId: SessionId, id: string): boolean {
  const parsed = parseSessionId(sessionId);
  if (!parsed.ok || commonDirOf(p) === null || typeof id !== 'string' || !ID.test(id)) return false;
  const relative = join(MARKS, parsed.value);
  const path = storePath(p, relative);
  const expected = Buffer.from(`${id}\n`);
  const safe = guardPath(p, relative, 'read');
  if (!safe.ok) {
    if (safe.error.code !== 'UNTRUSTED_FILE' || !guardPath(p, MARKS, 'read').ok) return false;
    repairPublishedFile(path, expected.length, found => found.equals(expected));
    if (!guardPath(p, relative, 'read').ok) return false;
  }
  const mark = readPrivate(path, MAX_ID_BYTES + 1);
  return mark.ok && mark.value.equals(expected);
}

/** Publish a complete mark without replacing an existing mark. The worker syncs it. */
export function writeConsentMark(p: ProjectRef, sessionId: SessionId, id: string): Result<void> {
  const parsed = parseSessionId(sessionId);
  if (!parsed.ok) return parsed;
  if (typeof id !== 'string' || !ID.test(id) || commonDirOf(p) === null) return err('BAD_INPUT');
  const target = join(MARKS, parsed.value);
  if (hasConsentMark(p, parsed.value, id)) return ok(undefined);
  const guard = guardPath(p, target, 'write');
  // Another session start can be between its two steps. Then look one more time.
  if (!guard.ok) return hasConsentMark(p, parsed.value, id) ? ok(undefined) : guard;
  const made = makePrivateDir(storePath(p, MARKS));
  if (!made.ok) return made;
  const name = stagingName(parsed.value);
  if (!name.ok) return name;
  const staged = join(MARKS, name.value);
  const checked = guardPath(p, staged, 'write');
  if (!checked.ok) return checked;
  const temp = storePath(p, staged);
  const written = createPrivateUnsynced(temp, `${id}\n`);
  if (!written.ok) return written;
  const published = linkMark(p, temp, target);
  const cleaned = unlinkIfPresent(temp);
  if (!cleaned.ok) return cleaned;
  if (hasConsentMark(p, parsed.value, id)) return ok(undefined);
  return published.ok ? err('UNTRUSTED_FILE') : published;
}

function linkMark(p: ProjectRef, temp: string, target: string): Result<void> {
  const guard = guardPath(p, target, 'write');
  if (!guard.ok) return guard;
  try {
    linkSync(temp, storePath(p, target));
    return ok(undefined);
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'EEXIST') return ok(undefined);
    return err('IO_ERROR');
  }
}
