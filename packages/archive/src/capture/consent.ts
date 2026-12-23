import { isUtf8 } from 'node:buffer';
import { link, unlink } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { NAMES, parseJson, parseSessionId } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { makePrivateDir, readPrivate, stagingName, writePrivateAsync } from '../fsx.js';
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
  if (!guardPath(p, relative, 'read').ok) return false;
  const mark = readPrivate(storePath(p, relative), MAX_ID_BYTES + 1);
  return mark.ok && mark.value.equals(Buffer.from(`${id}\n`));
}

/**
 * Publish complete bytes without replacing an existing mark. A two-link file cannot pass the read guard. The `fsync`
 * comes after the mark is published, so a stalled one cannot lose the session. A power cut before it can lose the mark.
 */
export async function writeConsentMark(p: ProjectRef, sessionId: SessionId, id: string): Promise<boolean> {
  const parsed = parseSessionId(sessionId);
  if (!parsed.ok || typeof id !== 'string' || !ID.test(id) || commonDirOf(p) === null) return false;
  const target = join(MARKS, parsed.value);
  const name = stagingName(parsed.value);
  if (!name.ok || !guardPath(p, target, 'write').ok || !makePrivateDir(storePath(p, MARKS)).ok) return false;
  const staged = join(MARKS, name.value);
  if (!guardPath(p, staged, 'write').ok) return false;
  const temp = storePath(p, staged);
  const written = await writePrivateAsync(temp, `${id}\n`);
  if (!written.ok) return false;
  try {
    if (guardPath(p, target, 'write').ok) await link(temp, storePath(p, target));
  } catch {
    // An earlier start can own the mark. Never replace it.
  }
  let removed = true;
  try { await unlink(temp); } catch { removed = false; }
  await written.value.sync();
  return removed && hasConsentMark(p, parsed.value, id);
}
