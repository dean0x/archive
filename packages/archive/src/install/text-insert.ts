import { isUtf8 } from 'node:buffer';
import { realpathSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { err, ok, parseJson } from '@internal/contract';
import type { Result } from '@internal/contract';
import {
  createPrivate, inspectPrivate, readUserFile, removePrivate, replaceUserFile, statPath, syncDirectory,
} from '../fsx.js';
import type { UserFile } from '../fsx.js';

/**
 * Add one member or one list element to a JSON file that a person and another tool own. An addition only adds bytes:
 * one run, in the indent and with the line ends that are there. A file that is not plain JSON is not repaired. This
 * module knows no agent and no file name. No text of the file goes out.
 */

const MAX_DEPTH = 64;
const MAX_BYTES = 1024 * 1024;
const BACKUP_SUFFIX = '.archive-backup';
const SPACE = new Set([' ', '\t', '\n', '\r']);

export type InsertRefusal = 'unparsable' | 'duplicate' | 'shape' | 'too-deep';

export type Insertion =
  | { readonly state: 'inserted'; readonly bytes: Buffer; readonly text: string }
  /** `equal` is true if the value that is there is the same as ours, in any layout. */
  | { readonly state: 'exists'; readonly equal: boolean }
  | { readonly state: InsertRefusal };

interface Target {
  /** The object names from the top. For an element, the last one names the list. */
  readonly path: readonly string[];
  /** The name of the new member, or `null` for a new element of a list. */
  readonly name: string | null;
  /** The exact text of the new value, on one line. */
  readonly value: string;
}

/** One member of an object, or one element of a list, by its place in the text. */
interface Item {
  readonly name: string | undefined;
  readonly start: number;
  readonly nameEnd: number;
  readonly valueStart: number;
  readonly end: number;
}

interface Container {
  readonly open: number;
  readonly close: number;
  readonly items: readonly Item[];
}

/** The index after the string that starts at `at`. The text is known to parse. */
function stringEnd(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return i + 1;
}

/** Count the open brackets outside strings, before any parse, so that no depth of a file can exhaust the stack. */
function depthOf(text: string): number {
  let depth = 0;
  let deepest = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') i = stringEnd(text, i) - 1;
    else if (char === '{' || char === '[') deepest = Math.max(deepest, ++depth);
    else if (char === '}' || char === ']') depth -= 1;
  }
  return deepest;
}

function skipSpace(text: string, at: number): number {
  let i = at;
  while (SPACE.has(text[i] ?? '')) i += 1;
  return i;
}

/** The index after the value that starts at `at`. */
function valueEnd(text: string, at: number): number {
  let depth = 0;
  let i = at;
  while (i < text.length) {
    const char = text[i] ?? '';
    if (char === '"') i = stringEnd(text, i);
    else if (char === '{' || char === '[') { depth += 1; i += 1; }
    else if (char === '}' || char === ']') { depth -= 1; i += 1; }
    else if (depth === 0) {
      while (i < text.length && !SPACE.has(text[i] ?? '') && !',]}'.includes(text[i] ?? '')) i += 1;
    } else i += 1;
    if (depth === 0) return i;
  }
  return i;
}

/** The members or elements of the object or list that opens at `open`. */
function containerAt(text: string, open: number): Container {
  const named = text[open] === '{';
  const items: Item[] = [];
  let i = skipSpace(text, open + 1);
  while (i < text.length && text[i] !== '}' && text[i] !== ']') {
    const start = i;
    let name: string | undefined;
    let nameEnd = start;
    if (named) {
      nameEnd = stringEnd(text, start);
      name = JSON.parse(text.slice(start, nameEnd)) as string;
      i = skipSpace(text, skipSpace(text, nameEnd) + 1);
    }
    const valueStart = i;
    const end = valueEnd(text, valueStart);
    items.push({ name, start, nameEnd, valueStart, end });
    i = skipSpace(text, end);
    if (text[i] === ',') i = skipSpace(text, i + 1);
  }
  return { open, close: i, items };
}

/** The indent of the line that holds the index. */
function indentAt(text: string, at: number): string {
  const start = text.lastIndexOf('\n', at - 1) + 1;
  let end = start;
  while (text[end] === ' ' || text[end] === '\t') end += 1;
  return text.slice(start, end);
}

/** The space between the item before and this item. */
function spaceBefore(text: string, item: Item): string {
  let start = item.start;
  while (SPACE.has(text[start - 1] ?? '')) start -= 1;
  return text.slice(start, item.start);
}

interface Layout {
  /** Where the run goes, and what stands before the new member or element. */
  readonly at: number;
  readonly lead: string;
  readonly eol: string;
  /** The indent of the new item, or `null` when the container is on one line. */
  readonly indent: string | null;
  readonly unit: string;
  readonly colon: string;
}

function colonOf(text: string, last: Item | undefined, lines: boolean): string {
  if (last?.name !== undefined) {
    const colon = text.slice(last.nameEnd, last.valueStart);
    if (!colon.includes('\n')) return colon;
  }
  return lines ? ': ' : ':';
}

/** Read from the container how its new item is laid out. */
function layoutOf(text: string, box: Container): Layout {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const fileUnit = /\n([ \t]+)/u.exec(text)?.[1] ?? '  ';
  const last = box.items.at(-1);
  if (last === undefined) {
    const inside = text.slice(box.open + 1, box.close);
    const lines = inside.includes('\n');
    const indent = lines ? indentAt(text, box.close) + fileUnit : null;
    const lead = indent === null ? inside : eol + indent;
    return { at: box.open + 1, lead, eol, indent, unit: fileUnit, colon: colonOf(text, last, lines) };
  }
  const space = spaceBefore(text, last);
  const lines = space.includes('\n');
  const colon = colonOf(text, last, lines);
  if (!lines) {
    // With one item only, the space before it is the space inside the brackets, not the space after a comma.
    const between = box.items.length > 1 || space !== '' ? space : colon.endsWith(' ') ? ' ' : '';
    return { at: last.end, lead: `,${between}`, eol, indent: null, unit: fileUnit, colon };
  }
  const indent = space.slice(space.lastIndexOf('\n') + 1);
  const outer = indentAt(text, box.open);
  const unit = indent.length > outer.length && indent.startsWith(outer) ? indent.slice(outer.length) : fileUnit;
  return { at: last.end, lead: `,${eol}${indent}`, eol, indent, unit, colon };
}

/**
 * The new item. `names` are the members that are not there yet, from the top. Each one holds the next in an object. For
 * a list element, the last one holds the value in a list. With no names, the item is the value itself.
 */
function render(layout: Layout, names: readonly string[], value: string, list: boolean): string {
  const [first] = names;
  if (first === undefined) return value;
  const { eol, indent, unit, colon } = layout;
  let text = value;
  for (let level = list ? names.length - 1 : names.length - 2; level >= 0; level -= 1) {
    const isList = list && level === names.length - 1;
    const [open, close] = isList ? ['[', ']'] : ['{', '}'];
    const inner = isList ? text : `${JSON.stringify(names[level + 1])}${colon}${text}`;
    const outer = indent === null ? '' : indent + unit.repeat(level);
    text = indent === null ? `${open}${inner}${close}` : `${open}${eol}${outer}${unit}${inner}${eol}${outer}${close}`;
  }
  return `${JSON.stringify(first)}${colon}${text}`;
}

interface Place {
  readonly box: Container;
  /** The names that are not there yet. */
  readonly missing: readonly string[];
}

const hasDuplicate = (box: Container): boolean => new Set(box.items.map(item => item.name)).size !== box.items.length;

/** Walk the path from the top. Each object on it has each name one time. */
function locate(text: string, target: Target): Result<Place | { readonly state: InsertRefusal }> {
  let box = containerAt(text, skipSpace(text, 0));
  if (text[box.open] !== '{') return ok({ state: 'shape' });
  for (const [index, name] of target.path.entries()) {
    if (hasDuplicate(box)) return ok({ state: 'duplicate' });
    const found = box.items.find(item => item.name === name);
    if (found === undefined) return ok({ box, missing: target.path.slice(index) });
    const wanted = target.name === null && index === target.path.length - 1 ? '[' : '{';
    if (text[found.valueStart] !== wanted) return ok({ state: 'shape' });
    box = containerAt(text, found.valueStart);
  }
  if (target.name !== null && hasDuplicate(box)) return ok({ state: 'duplicate' });
  return ok({ box, missing: [] });
}

/** The member or element that is there already: true if its value is equal to ours, and `undefined` if there is none. */
function present(text: string, box: Container, target: Target): boolean | undefined {
  const wanted: unknown = JSON.parse(target.value);
  const isEqual = (item: Item): boolean => isDeepStrictEqual(JSON.parse(text.slice(item.valueStart, item.end)), wanted);
  if (target.name === null) return box.items.some(isEqual) ? true : undefined;
  const found = box.items.find(item => item.name === target.name);
  return found === undefined ? undefined : isEqual(found);
}

/** The parsed old value with the addition. Its text shows the order of the names too. */
function expected(text: string, target: Target): string {
  const root = JSON.parse(text) as Record<string, unknown>;
  const define = (object: object, name: string, value: unknown) =>
    Object.defineProperty(object, name, { value, enumerable: true, writable: true, configurable: true });
  let at: unknown = root;
  for (const [index, name] of target.path.entries()) {
    const object = at as Record<string, unknown>;
    if (!Object.hasOwn(object, name)) define(object, name, target.name === null && index === target.path.length - 1 ? [] : {});
    at = object[name];
  }
  if (target.name === null) (at as unknown[]).push(JSON.parse(target.value));
  else define(at as object, target.name, JSON.parse(target.value));
  return JSON.stringify(root);
}

/** A value is JSON on one line with no space around it, so that it goes in as it is. */
function isValue(value: string): boolean {
  return typeof value === 'string' && value === value.trim() && !/[\r\n]/u.test(value) &&
    depthOf(value) <= MAX_DEPTH && parseJson(value).ok;
}

function insert(bytes: Buffer, target: Target): Result<Insertion> {
  if (!isValue(target.value) || target.path.length >= MAX_DEPTH) return err('BAD_INPUT');
  if (!isUtf8(bytes)) return ok({ state: 'unparsable' });
  // A byte order mark stays in this text, so the parse refuses it.
  const text = bytes.toString('utf8');
  if (depthOf(text) > MAX_DEPTH) return ok({ state: 'too-deep' });
  if (!parseJson(text).ok) return ok({ state: 'unparsable' });

  const place = locate(text, target);
  if (!place.ok) return place;
  if ('state' in place.value) return ok(place.value);
  const { box, missing } = place.value;
  if (missing.length === 0) {
    const equal = present(text, box, target);
    if (equal !== undefined) return ok({ state: 'exists', equal });
  }

  const layout = layoutOf(text, box);
  const names = target.name === null ? missing : [...missing, target.name];
  const item = render(layout, names, target.value, target.name === null);
  const next = `${text.slice(0, layout.at)}${layout.lead}${item}${text.slice(layout.at)}`;
  if (depthOf(next) > MAX_DEPTH) return ok({ state: 'too-deep' });
  const after = parseJson(next);
  if (!after.ok || JSON.stringify(after.value) !== expected(text, target)) return err('INTERNAL');
  return ok({ state: 'inserted', bytes: Buffer.from(next), text: target.value });
}

/** Add the member `name` to the object that `path` names. Each missing object on the path is made. */
export function insertMember(bytes: Buffer, path: readonly string[], name: string, value: string): Result<Insertion> {
  return insert(bytes, { path, name, value });
}

/** Add one element to the list that `path` names. An equal element that is there gives `exists`. */
export function insertElement(bytes: Buffer, path: readonly string[], value: string): Result<Insertion> {
  return path.length === 0 ? err('BAD_INPUT') : insert(bytes, { path, name: null, value });
}

export type FileInsert =
  | { readonly state: 'inserted'; readonly text: string; readonly backup: string }
  | { readonly state: 'exists'; readonly equal: boolean }
  | { readonly state: InsertRefusal | 'absent' | 'unsafe' | 'too-large' | 'changed' | 'backup-taken' };

export interface FileInsertOptions {
  /** The backup of an earlier insert into this file. When it is there, it stays and no second one is made. */
  readonly backup?: string | null;
  /** A test seam, injected only. It runs between the parse and the pre-rename check. */
  readonly afterParse?: () => void;
}

/** A real folder of this user that others can not write, or `undefined` when there is none. */
function ownFolder(folder: string): Result<BigIntStats | undefined> {
  const stat = statPath(folder);
  if (!stat.ok || stat.value === undefined) return stat;
  const own = stat.value.isDirectory() && stat.value.uid === BigInt(process.getuid?.() ?? -1) &&
    (stat.value.mode & 0o022n) === 0n;
  return own ? stat : err('UNTRUSTED_FILE');
}

/** The real path of a folder. A link above it is followed here, and the caller checks that the answer stays. */
function realFolder(folder: string): string | undefined {
  try {
    return realpathSync(folder);
  } catch {
    return undefined;
  }
}

/** The file is still the one that was read: the same identity, mode and bytes. */
function unchanged(path: string, before: UserFile): boolean {
  const now = readUserFile(path, MAX_BYTES);
  return now.ok && now.value !== undefined && now.value.stat.dev === before.stat.dev &&
    now.value.stat.ino === before.stat.ino && now.value.stat.mode === before.stat.mode &&
    now.value.bytes.equals(before.bytes);
}

/** Make the backup, private and on disk. A failed write leaves no part of it. */
function writeBackup(path: string, bytes: Buffer): Result<BigIntStats> {
  const made = createPrivate(path, bytes);
  if (!made.ok) {
    // `CONCURRENT_CHANGE` means that another writer made this file, so it stays.
    if (made.error.code !== 'CONCURRENT_CHANGE') removePrivate(path);
    return made;
  }
  const stat = inspectPrivate(path, 'file');
  const synced = syncDirectory(dirname(path));
  if (stat.ok && stat.value !== undefined && synced.ok) return ok(stat.value);
  removePrivate(path);
  return err('IO_ERROR');
}

function removeOurs(path: string, made: BigIntStats): void {
  const now = inspectPrivate(path, 'file');
  if (now.ok && now.value?.dev === made.dev && now.value.ino === made.ino) removePrivate(path);
}

/**
 * Run one insertion on a file of this user. The file keeps its mode, and `<name>.archive-backup` keeps the old bytes.
 * Each refusal, also a change by another writer before the rename, leaves no file of ours.
 */
export function insertIntoFile(
  path: string, addition: (bytes: Buffer) => Result<Insertion>, options: FileInsertOptions = {},
): Result<FileInsert> {
  if (!isAbsolute(path) || normalize(path) !== path) return err('BAD_INPUT');
  const given = dirname(path);
  const folder = realFolder(given);
  if (folder === undefined) {
    const missing = statPath(given);
    return ok({ state: missing.ok && missing.value === undefined ? 'absent' : 'unsafe' });
  }
  // The folder itself is no link. Only a folder above it can be one.
  const leaf = statPath(given);
  const before = ownFolder(folder);
  if (!leaf.ok || !leaf.value?.isDirectory() || !before.ok || before.value === undefined) return ok({ state: 'unsafe' });
  const identity = before.value;

  const target = join(folder, basename(path));
  const read = readUserFile(target, MAX_BYTES);
  if (!read.ok) {
    if (read.error.code === 'UNTRUSTED_FILE') return ok({ state: 'unsafe' });
    if (read.error.code === 'INPUT_TOO_LARGE') return ok({ state: 'too-large' });
    return read.error.code === 'CONCURRENT_CHANGE' ? ok({ state: 'changed' }) : read;
  }
  const file = read.value;
  if (file === undefined) return ok({ state: 'absent' });
  const added = addition(file.bytes);
  if (!added.ok) return added;
  if (added.value.state !== 'inserted') return ok(added.value);
  const { bytes, text } = added.value;
  if (bytes.length > MAX_BYTES) return ok({ state: 'too-large' });

  const backup = `${target}${BACKUP_SUFFIX}`;
  const old = statPath(backup);
  if (!old.ok) return ok({ state: 'backup-taken' });
  const kept = old.value !== undefined;
  if (kept && (options.backup !== backup || !inspectPrivate(backup, 'file').ok)) return ok({ state: 'backup-taken' });

  let made: BigIntStats | undefined;
  const written = replaceUserFile(target, bytes, Number(file.stat.mode & 0o777n), () => {
    if (!kept) {
      const copy = writeBackup(backup, file.bytes);
      if (!copy.ok) return copy;
      made = copy.value;
    }
    options.afterParse?.();
    const now = ownFolder(folder);
    const same = realFolder(given) === folder && now.ok && now.value?.dev === identity.dev &&
      now.value.ino === identity.ino && unchanged(target, file);
    return same ? ok(undefined) : err('CONCURRENT_CHANGE');
  });
  if (!written.ok) {
    if (made !== undefined) removeOurs(backup, made);
    return written.error.code === 'CONCURRENT_CHANGE' ? ok({ state: 'changed' }) : written;
  }
  const after = readUserFile(target, MAX_BYTES);
  return after.ok && after.value?.bytes.equals(bytes) === true ? ok({ state: 'inserted', text, backup }) : err('IO_ERROR');
}
