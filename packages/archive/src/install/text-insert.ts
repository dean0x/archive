import { isUtf8 } from 'node:buffer';
import { realpathSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { err, ok, parseJson } from '@internal/contract';
import type { Result } from '@internal/contract';
import {
  createPrivate, inspectPrivate, publishNewFile, readPrivate, readUserFile, removePrivate, replaceUserFile, statPath,
  syncDirectory,
} from '../fsx.js';
import type { UserFile } from '../fsx.js';

/**
 * Add, remove or replace one member or one list element of a JSON file that a person and another tool own. An addition
 * only adds bytes: one run, in the indent and with the line ends that are there. A removal takes out one run, and a
 * replacement changes the bytes of one value. A removal and a replacement need the old value, so that only that value
 * changes. A file that is not plain JSON is not repaired. This module knows no agent and no file name. No text of the
 * file goes out.
 */

const MAX_DEPTH = 64;
const MAX_BYTES = 1024 * 1024;
const BACKUP_SUFFIX = '.archive-backup';
/** A backup that no one names is taken over only after this time, so that no run that still works loses it. */
const BACKUP_AGE_MS = 10 * 60 * 1000;
const EMPTY_FILE = '{\n}\n';
const SPACE = new Set([' ', '\t', '\n', '\r']);

export type InsertRefusal = 'unparsable' | 'duplicate' | 'shape' | 'too-deep';
/** `missing`: there is no such value. `other`: the member has another value. */
export type ChangeRefusal = InsertRefusal | 'missing' | 'other';

export type Insertion =
  | { readonly state: 'inserted'; readonly bytes: Buffer; readonly text: string }
  /** `equal` is true if the value that is there is the same as ours, in any layout. */
  | { readonly state: 'exists'; readonly equal: boolean }
  | { readonly state: InsertRefusal };

export type Removal =
  | { readonly state: 'removed'; readonly bytes: Buffer }
  | { readonly state: ChangeRefusal };

export type Replacement =
  | { readonly state: 'replaced'; readonly bytes: Buffer; readonly text: string }
  | { readonly state: ChangeRefusal };

interface Target {
  /** The object names from the top. For an element, the last one names the list. */
  readonly path: readonly string[];
  /** The name of the member, or `null` for an element of a list. */
  readonly name: string | null;
  /** The exact text of the new value, or of the old value that is looked for, on one line. */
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

/** Set a member as an own field, also one with the name `__proto__`. */
const define = (object: object, name: string, value: unknown) =>
  Object.defineProperty(object, name, { value, enumerable: true, writable: true, configurable: true });

/** The parsed old value with the addition. Its text shows the order of the names too. */
function expected(text: string, target: Target): string {
  const root = JSON.parse(text) as Record<string, unknown>;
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

/** The text of a file that is plain JSON within the depth limit, or why it is not. */
function plainJson(bytes: Buffer): string | { readonly state: InsertRefusal } {
  if (!isUtf8(bytes)) return { state: 'unparsable' };
  // A byte order mark stays in this text, so the parse refuses it.
  const text = bytes.toString('utf8');
  if (depthOf(text) > MAX_DEPTH) return { state: 'too-deep' };
  return parseJson(text).ok ? text : { state: 'unparsable' };
}

function insert(bytes: Buffer, target: Target): Result<Insertion> {
  if (!isValue(target.value) || target.path.length >= MAX_DEPTH) return err('BAD_INPUT');
  const text = plainJson(bytes);
  if (typeof text !== 'string') return ok(text);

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

/**
 * The parsed value with the order of its names, in no layout. `undefined` if an object in it holds a name two times,
 * because a parse would hide one of the two. The text parses and is within the depth limit.
 */
function comparable(text: string): string | undefined {
  const open = text.startsWith('{') || text.startsWith('[') ? [0] : [];
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    const box = containerAt(text, at);
    if (text[at] === '{' && hasDuplicate(box)) return undefined;
    for (const { valueStart } of box.items) {
      if (text[valueStart] === '{' || text[valueStart] === '[') open.push(valueStart);
    }
  }
  return JSON.stringify(JSON.parse(text));
}

interface Found {
  readonly box: Container;
  readonly at: number;
}

/** The one member or element whose value is the old one. */
function findOld(text: string, target: Target): Result<Found | { readonly state: ChangeRefusal }> {
  const place = locate(text, target);
  if (!place.ok) return place;
  if ('state' in place.value) return ok(place.value);
  const { box, missing } = place.value;
  if (missing.length > 0) return ok({ state: 'missing' });
  const wanted = comparable(target.value);
  const isOld = (item: Item): boolean => comparable(text.slice(item.valueStart, item.end)) === wanted;
  if (target.name === null) {
    const [at, second] = box.items.flatMap((item, index) => isOld(item) ? [index] : []);
    if (at === undefined) return ok({ state: 'missing' });
    return ok(second === undefined ? { box, at } : { state: 'duplicate' });
  }
  const at = box.items.findIndex(item => item.name === target.name);
  const item = box.items[at];
  if (item === undefined) return ok({ state: 'missing' });
  return ok(isOld(item) ? { box, at } : { state: 'other' });
}

/** The one run of an item with one comma. For the last item it is the run that an insert adds. */
function removedRun(box: Container, at: number, item: Item): readonly [number, number] {
  const next = box.items[at + 1];
  if (next !== undefined) return [item.start, next.start];
  return [box.items[at - 1]?.end ?? box.open + 1, item.end];
}

/** The parsed old value without the item, or with `value` at its place. */
function changedValue(text: string, target: Target, at: number, value: string | null): string {
  const root = JSON.parse(text) as Record<string, unknown>;
  let holder: unknown = root;
  for (const name of target.path) holder = (holder as Record<string, unknown>)[name];
  if (target.name === null) {
    const list = holder as unknown[];
    if (value === null) list.splice(at, 1);
    else list[at] = JSON.parse(value) as unknown;
  } else if (value === null) {
    delete (holder as Record<string, unknown>)[target.name];
  } else {
    define(holder as object, target.name, JSON.parse(value));
  }
  return JSON.stringify(root);
}

/** The file without the old value, or with `value` at its place. Each other value and each other byte stays. */
function change(
  bytes: Buffer, target: Target, value: string | null,
): Result<{ readonly bytes: Buffer } | { readonly state: ChangeRefusal }> {
  if (!isValue(target.value) || comparable(target.value) === undefined || (value !== null && !isValue(value)) ||
      target.path.length >= MAX_DEPTH) return err('BAD_INPUT');
  const text = plainJson(bytes);
  if (typeof text !== 'string') return ok(text);
  const found = findOld(text, target);
  if (!found.ok) return found;
  if ('state' in found.value) return ok(found.value);
  const { box, at } = found.value;
  const item = box.items[at];
  if (item === undefined) return err('INTERNAL');
  const [from, to] = value === null ? removedRun(box, at, item) : [item.valueStart, item.end];
  const next = `${text.slice(0, from)}${value ?? ''}${text.slice(to)}`;
  if (depthOf(next) > MAX_DEPTH) return ok({ state: 'too-deep' });
  const after = parseJson(next);
  if (!after.ok || JSON.stringify(after.value) !== changedValue(text, target, at, value)) return err('INTERNAL');
  return ok({ bytes: Buffer.from(next) });
}

function removal(bytes: Buffer, target: Target): Result<Removal> {
  const done = change(bytes, target, null);
  if (!done.ok) return done;
  return ok('bytes' in done.value ? { state: 'removed', bytes: done.value.bytes } : done.value);
}

function replacement(bytes: Buffer, target: Target, value: string): Result<Replacement> {
  const done = change(bytes, target, value);
  if (!done.ok) return done;
  return ok('bytes' in done.value ? { state: 'replaced', bytes: done.value.bytes, text: value } : done.value);
}

/** Take out the member `name` if its value is `old`. The objects on the path stay. */
export function removeMember(bytes: Buffer, path: readonly string[], name: string, old: string): Result<Removal> {
  return removal(bytes, { path, name, value: old });
}

/** Take out the one element that is equal to `old`. */
export function removeElement(bytes: Buffer, path: readonly string[], old: string): Result<Removal> {
  return path.length === 0 ? err('BAD_INPUT') : removal(bytes, { path, name: null, value: old });
}

/** Put `value` where the member `name` has the value `old`. */
export function replaceMember(
  bytes: Buffer, path: readonly string[], name: string, old: string, value: string,
): Result<Replacement> {
  return replacement(bytes, { path, name, value: old }, value);
}

/** Put `value` in the place of the one element that is equal to `old`. */
export function replaceElement(bytes: Buffer, path: readonly string[], old: string, value: string): Result<Replacement> {
  return path.length === 0 ? err('BAD_INPUT') : replacement(bytes, { path, name: null, value: old }, value);
}

/** Why a file is not changed: it is not there, it fails a guard, it is too large, or another writer changed it. */
export type FileRefusal = 'absent' | 'unsafe' | 'too-large' | 'changed';

export type FileInsert =
  | { readonly state: 'inserted'; readonly text: string; readonly backup: string | null }
  | { readonly state: 'exists'; readonly equal: boolean }
  | { readonly state: InsertRefusal | FileRefusal | 'backup-taken' | 'refused' };

export type FileRemoval = { readonly state: 'removed' } | { readonly state: ChangeRefusal | FileRefusal | 'refused' };

export type FileReplacement =
  | { readonly state: 'replaced'; readonly text: string }
  | { readonly state: ChangeRefusal | FileRefusal | 'refused' };

export interface FileChangeOptions {
  /** A test seam, injected only. It runs between the parse and the pre-rename check. */
  readonly afterParse?: () => void;
  /** Asked directly before the last check of the old bytes. `false`: nothing is written. */
  readonly mayWrite?: () => boolean;
}

export interface FileInsertOptions extends FileChangeOptions {
  /** The backup of an earlier insert into this file. When it is there, it stays and no second one is made. */
  readonly backup?: string | null;
  /** Make an absent file in a folder that is there, private and with our value only. It has no backup. */
  readonly create?: boolean;
  /** The clock for the age of a backup that no one names. */
  readonly now?: () => number;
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

/** Make a private file of ours, on disk. A failed write leaves no part of it. */
function writeNew(path: string, bytes: Buffer): Result<BigIntStats> {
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

/** A file in a folder that passed the guard. */
interface Opened {
  readonly target: string;
  /** `undefined` if there is no file. */
  readonly file: UserFile | undefined;
  /** The folder is still the one that was checked, and only this user can write it. */
  readonly sameFolder: () => boolean;
}

/** The one way to a file of a person: each read, change and removal here has these guards. */
function openFile(path: string): Result<Opened | { readonly state: FileRefusal }> {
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
  const sameFolder = (): boolean => {
    const now = ownFolder(folder);
    return realFolder(given) === folder && now.ok && now.value?.dev === identity.dev && now.value.ino === identity.ino;
  };

  const target = join(folder, basename(path));
  const read = readUserFile(target, MAX_BYTES);
  if (read.ok) return ok({ target, file: read.value, sameFolder });
  if (read.error.code === 'UNTRUSTED_FILE') return ok({ state: 'unsafe' });
  if (read.error.code === 'INPUT_TOO_LARGE') return ok({ state: 'too-large' });
  return read.error.code === 'CONCURRENT_CHANGE' ? ok({ state: 'changed' }) : read;
}

/** The bytes of a file of a person, read with the guards of a change. */
export function readGuarded(
  path: string,
): Result<{ readonly state: 'read'; readonly bytes: Buffer } | { readonly state: FileRefusal }> {
  const opened = openFile(path);
  if (!opened.ok) return opened;
  if ('state' in opened.value) return ok(opened.value);
  const { file } = opened.value;
  return ok(file === undefined ? { state: 'absent' } : { state: 'read', bytes: file.bytes });
}

/**
 * Put new bytes in the place of the file, which keeps its mode. `changed`: another writer changed the file, so it stays.
 * `refused`: `mayWrite` said no. `prepare` runs before the last checks, and `undo` runs if the file was not replaced.
 */
function writeOver(
  { target, sameFolder }: Opened, file: UserFile, bytes: Buffer,
  { prepare, undo, mayWrite = () => true }: {
    readonly prepare: () => Result<void>; readonly undo: () => void; readonly mayWrite?: (() => boolean) | undefined;
  },
): Result<'written' | 'changed' | 'refused'> {
  let refused = false;
  const written = replaceUserFile(target, bytes, Number(file.stat.mode & 0o777n), () => {
    const ready = prepare();
    if (!ready.ok) return ready;
    refused = !mayWrite();
    if (refused) return err('NOT_ACTIVE');
    // The last check before the rename, so that the time in which a change of another writer is lost stays short.
    return sameFolder() && unchanged(target, file) ? ok(undefined) : err('CONCURRENT_CHANGE');
  });
  if (!written.ok) {
    undo();
    if (refused) return ok('refused');
    return written.error.code === 'CONCURRENT_CHANGE' ? ok('changed') : written;
  }
  const after = readUserFile(target, MAX_BYTES);
  return after.ok && after.value?.bytes.equals(bytes) === true ? ok('written') : err('IO_ERROR');
}

/**
 * Is a backup that no one names the one of a run of ours that stopped? It is a private file of this user, older than
 * ten minutes, and it holds the bytes of the file, or the bytes that exactly our addition turns into the file.
 */
function isLeftover(
  backup: string, bytes: Buffer, addition: (bytes: Buffer) => Result<Insertion>, now: () => number = Date.now,
): boolean {
  const stat = inspectPrivate(backup, 'file');
  if (!stat.ok || stat.value === undefined || now() - Number(stat.value.mtimeMs) <= BACKUP_AGE_MS) return false;
  const old = readPrivate(backup, MAX_BYTES);
  if (!old.ok) return false;
  if (old.value.equals(bytes)) return true;
  const again = addition(old.value);
  return again.ok && again.value.state === 'inserted' && again.value.bytes.equals(bytes);
}

/** The backup of an insert whose caller stopped before it kept the name, or `null`. It changes nothing. */
export function unnamedBackup(
  path: string, addition: (bytes: Buffer) => Result<Insertion>, options: Pick<FileInsertOptions, 'now'> = {},
): Result<string | null> {
  const opened = openFile(path);
  if (!opened.ok) return opened;
  if ('state' in opened.value || opened.value.file === undefined) return ok(null);
  const backup = `${opened.value.target}${BACKUP_SUFFIX}`;
  return ok(isLeftover(backup, opened.value.file.bytes, addition, options.now) ? backup : null);
}

function createFile(
  opened: Opened, addition: (bytes: Buffer) => Result<Insertion>, options: FileInsertOptions,
): Result<FileInsert> {
  const added = addition(Buffer.from(EMPTY_FILE));
  if (!added.ok) return added;
  if (added.value.state !== 'inserted') return ok(added.value);
  const { bytes, text } = added.value;
  options.afterParse?.();
  if (!opened.sameFolder()) return ok({ state: 'changed' });
  const made = publishNewFile(opened.target, bytes, options.mayWrite ?? (() => true));
  if (!made.ok) return made;
  if (made.value === 'made') return ok({ state: 'inserted', text, backup: null });
  return ok({ state: made.value === 'taken' ? 'changed' : 'refused' });
}

/**
 * Run one insertion on a file of this user. The file keeps its mode, and `<name>.archive-backup` keeps the old bytes.
 * Each refusal, also a change by another writer before the rename, leaves no file of ours.
 */
export function insertIntoFile(
  path: string, addition: (bytes: Buffer) => Result<Insertion>, options: FileInsertOptions = {},
): Result<FileInsert> {
  const opened = openFile(path);
  if (!opened.ok) return opened;
  if ('state' in opened.value) return ok(opened.value);
  const { target, file } = opened.value;
  if (file === undefined) return options.create ? createFile(opened.value, addition, options) : ok({ state: 'absent' });
  const added = addition(file.bytes);
  if (!added.ok) return added;
  if (added.value.state !== 'inserted') return ok(added.value);
  const { bytes, text } = added.value;
  if (bytes.length > MAX_BYTES) return ok({ state: 'too-large' });

  const backup = `${target}${BACKUP_SUFFIX}`;
  const old = statPath(backup);
  if (!old.ok) return ok({ state: 'backup-taken' });
  const kept = old.value !== undefined;
  const named = options.backup === backup && inspectPrivate(backup, 'file').ok;
  if (kept && !named && !isLeftover(backup, file.bytes, addition, options.now)) return ok({ state: 'backup-taken' });

  let made: BigIntStats | undefined;
  const written = writeOver(opened.value, file, bytes, {
    prepare: () => {
      if (!kept) {
        const copy = writeNew(backup, file.bytes);
        if (!copy.ok) return copy;
        made = copy.value;
      }
      options.afterParse?.();
      return ok(undefined);
    },
    undo: () => {
      if (made !== undefined) removeOurs(backup, made);
    },
    mayWrite: options.mayWrite,
  });
  if (!written.ok) return written;
  return ok(written.value === 'written' ? { state: 'inserted', text, backup } : { state: written.value });
}

/** Run one removal or replacement on a file of this user. It keeps its mode, and no backup is made. */
function changeFile<T extends Removal | Replacement>(
  path: string, edit: (bytes: Buffer) => Result<T>, options: FileChangeOptions,
): Result<T | { readonly state: FileRefusal | 'refused' }> {
  const opened = openFile(path);
  if (!opened.ok) return opened;
  if ('state' in opened.value) return ok(opened.value);
  const { file } = opened.value;
  if (file === undefined) return ok({ state: 'absent' });
  const edited = edit(file.bytes);
  if (!edited.ok) return edited;
  const value: Removal | Replacement = edited.value;
  if (!('bytes' in value)) return edited;
  if (value.bytes.length > MAX_BYTES) return ok({ state: 'too-large' });
  const written = writeOver(opened.value, file, value.bytes, {
    prepare: () => {
      options.afterParse?.();
      return ok(undefined);
    },
    undo: () => undefined,
    mayWrite: options.mayWrite,
  });
  if (!written.ok) return written;
  return written.value === 'written' ? edited : ok({ state: written.value });
}

export function removeFromFile(
  path: string, edit: (bytes: Buffer) => Result<Removal>, options: FileChangeOptions = {},
): Result<FileRemoval> {
  const done = changeFile(path, edit, options);
  if (!done.ok) return done;
  const { value } = done;
  return ok(value.state === 'removed' ? { state: 'removed' } : { state: value.state });
}

export function replaceInFile(
  path: string, edit: (bytes: Buffer) => Result<Replacement>, options: FileChangeOptions = {},
): Result<FileReplacement> {
  const done = changeFile(path, edit, options);
  if (!done.ok) return done;
  const { value } = done;
  return ok(value.state === 'replaced' ? { state: 'replaced', text: value.text } : { state: value.state });
}

/**
 * Remove the backup of a settings file. It goes only if it is a private file of this user, and only after the settings
 * file was read, parsed, and holds nothing of ours. So a person whose settings file is gone or broken keeps the backup.
 */
export function removeBackup(path: string, holdsOurs: (bytes: Buffer) => boolean): Result<'removed' | 'absent' | 'kept'> {
  const present = statPath(`${path}${BACKUP_SUFFIX}`);
  if (present.ok && present.value === undefined) return ok('absent');
  const opened = openFile(path);
  if (!opened.ok) return opened;
  if ('state' in opened.value) return ok('kept');
  const { target, file } = opened.value;
  if (file === undefined || typeof plainJson(file.bytes) !== 'string' || holdsOurs(file.bytes)) return ok('kept');
  const backup = `${target}${BACKUP_SUFFIX}`;
  if (!inspectPrivate(backup, 'file').ok) return ok('kept');
  const removed = removePrivate(backup);
  return removed.ok ? ok('removed') : removed;
}
