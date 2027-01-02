import { isUtf8 } from 'node:buffer';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { err, ok, parseJson } from '@internal/contract';
import type { Result } from '@internal/contract';
import {
  createPrivate, inspectPrivate, publishNewFile, readPrivate, readUserFile, removePrivate, repairPublishedFile,
  replaceUserFile, sameFileVersion, statPath, syncDirectory,
} from '../fsx.js';
import type { UserFile } from '../fsx.js';
import { system } from '../system.js';

/**
 * Add, remove or replace one member or one list element of a JSON file that a person and another tool own. An addition
 * only adds bytes, in the indent and with the line ends that are there. A removal takes out the item and one comma,
 * and a replacement changes the bytes of one value. A removal and a replacement need the old value, so that only that
 * value changes. A file that is not plain JSON is not repaired. A caller can say that a file may hold comments and
 * commas after last items: those stay, and no change deletes a comment. This module knows no agent and no file name.
 */

const MAX_DEPTH = 64;
const MAX_BYTES = 1024 * 1024;
const BACKUP_SUFFIX = '.archive-backup';
/** A backup that no one names is taken over only after this time, so that no run that still works loses it. */
const BACKUP_AGE_MS = 10 * 60 * 1000;
const EMPTY_FILE = '{\n}\n';
const SPACE = new Set([' ', '\t', '\n', '\r']);
const LINE_END = new Set(['\n', '\r']);
/** A comma after one of these has no value before it. */
const NO_VALUE = new Set(['', '{', '[', ',', ':']);

/** `jsonc`: the file may hold `//` and block comments, and one comma after the last item of an object or a list. */
export type Syntax = 'json' | 'jsonc';

export type InsertRefusal = 'unparsable' | 'duplicate' | 'shape' | 'too-deep';
/** `missing`: there is no such value. `other`: the member has another value. */
export type ChangeRefusal = InsertRefusal | 'missing' | 'other';

export type Insertion =
  | { readonly state: 'inserted'; readonly bytes: Buffer; readonly text: string }
  /** `equal` is true if the value that is there is the same as ours, in any layout. `commented`: it holds a comment. */
  | { readonly state: 'exists'; readonly equal: boolean; readonly commented?: true }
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

/** A part of the text: from the first index to the one after the last. */
type Span = readonly [number, number];

/**
 * The text of a file, and a second text of the same length that is plain JSON if the file is good: a space stands for
 * each character of a comment, but a line end stays, and for each comma after a last item. Each place is found in the
 * second text, and each change goes into the first one.
 */
interface Doc {
  readonly text: string;
  readonly plain: string;
  /** In the order of the text. */
  readonly comments: readonly Span[];
}

/** The index after the string that starts at `at`. The text is known to parse. */
function stringEnd(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return i + 1;
}

/** The index after the comment that starts at `at`, or `undefined` for a block comment with no end. */
function commentEnd(text: string, at: number): number | undefined {
  if (text[at + 1] === '*') {
    const close = text.indexOf('*/', at + 2);
    return close < 0 ? undefined : close + 2;
  }
  let i = at + 2;
  while (i < text.length && !LINE_END.has(text[i] ?? '')) i += 1;
  return i;
}

/** The text with a space for each character of the spans, but a line end stays. The spans are in order and apart. */
function blank(text: string, spans: readonly Span[]): string {
  let out = '';
  let at = 0;
  for (const [from, to] of spans) {
    // No `u` flag: each code unit gets its space, so that each index stays.
    out += text.slice(at, from) + text.slice(from, to).replace(/[^\r\n]/g, ' ');
    at = to;
  }
  return out + text.slice(at);
}

/** Comments are found outside strings only. `undefined` for a block comment with no end. */
function commented(text: string): Doc | undefined {
  const comments: Span[] = [];
  const commas: Span[] = [];
  let before = '';
  // The last comma, if it has a value before it and nothing but space and comments after it.
  let comma = -1;
  let i = 0;
  while (i < text.length) {
    const char = text[i] ?? '';
    if (char === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const end = commentEnd(text, i);
      if (end === undefined) return undefined;
      comments.push([i, end]);
      i = end;
    } else if (SPACE.has(char)) {
      i += 1;
    } else {
      if (comma >= 0 && (char === '}' || char === ']')) commas.push([comma, comma + 1]);
      comma = char === ',' && !NO_VALUE.has(before) ? i : -1;
      before = char;
      i = char === '"' ? stringEnd(text, i) : i + 1;
    }
  }
  return { text, plain: blank(blank(text, comments), commas), comments };
}

const docOf = (text: string, syntax: Syntax): Doc | undefined =>
  syntax === 'jsonc' ? commented(text) : { text, plain: text, comments: [] };

const commentsOf = ({ text, comments }: Doc): readonly string[] => comments.map(([from, to]) => text.slice(from, to));

/** Does a comment start in this part? */
const holdsComment = ({ comments }: Doc, from: number, to: number): boolean =>
  comments.some(([start]) => start >= from && start < to);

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

const lineStart = (text: string, at: number): number => text.lastIndexOf('\n', at - 1) + 1;

/** The indent of the line that holds the index. */
function indentAt(text: string, at: number): string {
  const start = lineStart(text, at);
  let end = start;
  while (text[end] === ' ' || text[end] === '\t') end += 1;
  return text.slice(start, end);
}

/** `indentAt`, but a line that starts inside a comment takes the indent of the line where the comment starts. */
function lineIndent({ text, comments }: Doc, at: number): string {
  let from = at;
  let line = lineStart(text, from);
  // From the last comment back to the first one, one time.
  for (let k = comments.length - 1; k >= 0; k -= 1) {
    const [start, end] = comments[k] ?? [0, 0];
    if (end <= line) break;
    if (start < line) {
      from = start;
      line = lineStart(text, from);
    }
  }
  return indentAt(text, from);
}

/** The indent of the first indented line that is not inside a comment and does not start with one. */
function unitOf({ text, comments }: Doc): string {
  let k = 0;
  for (const found of text.matchAll(/\n([ \t]+)/gu)) {
    const start = found.index + 1;
    const indent = found[1] ?? '';
    while ((comments[k]?.[1] ?? Infinity) <= start) k += 1;
    const comment = comments[k];
    if (comment === undefined || (comment[0] >= start && comment[0] !== start + indent.length)) return indent;
  }
  return '  ';
}

/** The space between the item before and this item. */
function spaceBefore(text: string, item: Item): string {
  let start = item.start;
  while (SPACE.has(text[start - 1] ?? '')) start -= 1;
  return text.slice(start, item.start);
}

/** The index of the first character at or after `at` that is no space and no part of a comment. */
function nextToken({ text, comments }: Doc, at: number): number {
  let i = skipSpace(text, at);
  for (const [from, to] of comments) if (from === i) i = skipSpace(text, to);
  return i;
}

interface Layout {
  /** Where the new item goes, and what stands before and after it. */
  readonly at: number;
  readonly lead: string;
  readonly tail: string;
  /** Where the comma after the last item goes, or `null` if none is needed. */
  readonly comma: number | null;
  readonly eol: string;
  /** The indent of the new item, or `null` when the container is on one line. */
  readonly indent: string | null;
  readonly unit: string;
  readonly colon: string;
}

function colonOf({ text, plain }: Doc, last: Item | undefined, lines: boolean): string {
  if (last?.name !== undefined) {
    const colon = text.slice(last.nameEnd, last.valueStart);
    // A comment between a name and its value is not copied.
    if (!colon.includes('\n') && colon === plain.slice(last.nameEnd, last.valueStart)) return colon;
  }
  return lines ? ': ' : ':';
}

/**
 * Read from the container how its new item is laid out. The item goes after all that is inside: the last item, a comma
 * after it and each comment.
 */
function layoutOf(doc: Doc, box: Container): Layout {
  const { text, plain } = doc;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const fileUnit = unitOf(doc);
  const last = box.items.at(-1);

  const comment = doc.comments.findLast(([from]) => from > box.open && from < box.close);
  let at = box.close;
  while (SPACE.has(text[at - 1] ?? '')) at -= 1;
  // The spaces at the end of a `//` comment are part of it.
  at = Math.max(at, comment?.[1] ?? 0);
  const lineComment = comment !== undefined && comment[1] === at && text[comment[0] + 1] === '/';

  if (last === undefined) {
    const lines = plain.slice(box.open + 1, box.close).includes('\n');
    const indent = lines ? lineIndent(doc, box.close) + fileUnit : null;
    const space = comment === undefined ? text.slice(box.open + 1, box.close) : ' ';
    const lead = indent === null ? space : eol + indent;
    return { at, lead, tail: '', comma: null, eol, indent, unit: fileUnit, colon: colonOf(doc, last, lines) };
  }

  const lines = spaceBefore(plain, last).includes('\n');
  const colon = colonOf(doc, last, lines);
  const next = nextToken(doc, last.end);
  const trailing = text[next] === ',';
  const comma = trailing ? null : last.end;
  const tail = trailing ? ',' : '';
  const indent = lines ? lineIndent(doc, last.start) : null;
  // With one item only, the space before it is the space inside the brackets, not the space after a comma.
  const near = spaceBefore(text, last);
  const between = box.items.length > 1 || near !== '' ? near : colon.endsWith(' ') ? ' ' : '';
  const afterComment = at > (trailing ? next + 1 : last.end);
  // After a `//` comment there is always a line end first.
  const lead = lines || lineComment ? eol + (indent ?? lineIndent(doc, last.start)) : afterComment ? between || ' ' : between;
  let unit = fileUnit;
  if (indent !== null) {
    const outer = lineIndent(doc, box.open);
    if (indent.length > outer.length && indent.startsWith(outer)) unit = indent.slice(outer.length);
  }
  return { at, lead, tail, comma, eol, indent, unit, colon };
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

/** A file that is plain JSON within the depth limit after the named syntax is taken into account, or why it is not. */
function documentOf(bytes: Buffer, syntax: Syntax): Doc | { readonly state: InsertRefusal } {
  if (!isUtf8(bytes)) return { state: 'unparsable' };
  // A byte order mark stays in this text, so the parse refuses it.
  const doc = docOf(bytes.toString('utf8'), syntax);
  if (doc === undefined) return { state: 'unparsable' };
  if (depthOf(doc.plain) > MAX_DEPTH) return { state: 'too-deep' };
  return parseJson(doc.plain).ok ? doc : { state: 'unparsable' };
}

/** The value of a file, as a change reads it, or why no change is made. */
export function readValue(
  bytes: Buffer, syntax: Syntax = 'json',
): { readonly state: 'read'; readonly value: unknown } | { readonly state: InsertRefusal } {
  const doc = documentOf(bytes, syntax);
  return 'state' in doc ? doc : { state: 'read', value: JSON.parse(doc.plain) as unknown };
}

/**
 * The new text, if it is within the depth limit, parses to the wanted value and holds the same comments in the same
 * order. A new text that does not is a fault of this module, and nothing is written.
 */
function verified(before: Doc, next: string, syntax: Syntax, wanted: string): Result<Buffer | { readonly state: 'too-deep' }> {
  const after = docOf(next, syntax);
  if (after === undefined) return err('INTERNAL');
  if (depthOf(after.plain) > MAX_DEPTH) return ok({ state: 'too-deep' });
  const parsed = parseJson(after.plain);
  const same = parsed.ok && JSON.stringify(parsed.value) === wanted && isDeepStrictEqual(commentsOf(after), commentsOf(before));
  return same ? ok(Buffer.from(next)) : err('INTERNAL');
}

function insert(bytes: Buffer, target: Target, syntax: Syntax): Result<Insertion> {
  if (!isValue(target.value) || target.path.length >= MAX_DEPTH) return err('BAD_INPUT');
  const doc = documentOf(bytes, syntax);
  if ('state' in doc) return ok(doc);
  const { text, plain } = doc;

  const place = locate(plain, target);
  if (!place.ok) return place;
  if ('state' in place.value) return ok(place.value);
  const { box, missing } = place.value;
  if (missing.length === 0) {
    const equal = present(plain, box, target);
    if (equal !== undefined) {
      const member = target.name === null ? undefined : box.items.find(item => item.name === target.name);
      const commented = member !== undefined && holdsComment(doc, member.start, member.end);
      return ok({ state: 'exists', equal, ...(commented ? { commented } : {}) });
    }
  }

  const layout = layoutOf(doc, box);
  const names = target.name === null ? missing : [...missing, target.name];
  const item = render(layout, names, target.value, target.name === null);
  const { at, lead, tail, comma } = layout;
  const head = comma === null ? text.slice(0, at) : `${text.slice(0, comma)},${text.slice(comma, at)}`;
  const done = verified(doc, `${head}${lead}${item}${tail}${text.slice(at)}`, syntax, expected(plain, target));
  if (!done.ok) return done;
  if ('state' in done.value) return ok(done.value);
  return ok({ state: 'inserted', bytes: done.value, text: target.value });
}

/** Add the member `name` to the object that `path` names. Each missing object on the path is made. */
export function insertMember(
  bytes: Buffer, path: readonly string[], name: string, value: string, syntax: Syntax = 'json',
): Result<Insertion> {
  return insert(bytes, { path, name, value }, syntax);
}

/** Add one element to the list that `path` names. An equal element that is there gives `exists`. */
export function insertElement(
  bytes: Buffer, path: readonly string[], value: string, syntax: Syntax = 'json',
): Result<Insertion> {
  return path.length === 0 ? err('BAD_INPUT') : insert(bytes, { path, name: null, value }, syntax);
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

/**
 * Where the run of an item starts: with the space before it, but never in a comment. A `//` comment before it keeps its
 * line end unless a line end comes directly at `rest`, the first index after the run: all else, a space too, would
 * become a part of the comment.
 */
function runStart({ text, comments }: Doc, item: Item, rest: number): number {
  let from = item.start;
  while (SPACE.has(text[from - 1] ?? '')) from -= 1;
  const comment = comments.findLast(([start]) => start < item.start);
  if (comment === undefined || comment[1] < from) return from;
  return text[comment[0] + 1] === '/' && !LINE_END.has(text[rest] ?? '') ? item.start : comment[1];
}

/**
 * The runs that take out one item and one comma, in order. No comment is part of them. For the last item they are the
 * runs that an insert adds.
 */
function removedRuns(doc: Doc, box: Container, at: number, item: Item): readonly Span[] {
  const { text } = doc;
  const next = box.items[at + 1];
  const comma = nextToken(doc, item.end);
  if (next !== undefined) {
    if (!holdsComment(doc, item.end, next.start)) return [[item.start, next.start]];
    let to = comma + 1;
    while (text[to] === ' ' || text[to] === '\t') to += 1;
    return [[item.start, item.end], [comma, to]];
  }
  if (text[comma] === ',') {
    const from = runStart(doc, item, comma === item.end ? comma + 1 : item.end);
    return [[from, item.end], [comma, comma + 1]];
  }
  const previous = box.items[at - 1];
  if (previous !== undefined && !holdsComment(doc, previous.end, item.start)) return [[previous.end, item.end]];
  const run: Span = [runStart(doc, item, item.end), item.end];
  if (previous === undefined) return [run];
  const before = nextToken(doc, previous.end);
  return [[before, before + 1], run];
}

/** The text without the runs, which are in order and apart. */
const cut = (text: string, runs: readonly Span[]): string =>
  runs.reduceRight((out, [from, to]) => out.slice(0, from) + out.slice(to), text);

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
  bytes: Buffer, target: Target, value: string | null, syntax: Syntax,
): Result<{ readonly bytes: Buffer } | { readonly state: ChangeRefusal }> {
  if (!isValue(target.value) || comparable(target.value) === undefined || (value !== null && !isValue(value)) ||
      target.path.length >= MAX_DEPTH) return err('BAD_INPUT');
  const doc = documentOf(bytes, syntax);
  if ('state' in doc) return ok(doc);
  const { text, plain } = doc;
  const found = findOld(plain, target);
  if (!found.ok) return found;
  if ('state' in found.value) return ok(found.value);
  const { box, at } = found.value;
  const item = box.items[at];
  if (item === undefined) return err('INTERNAL');
  // A removal takes the name too. A value with a comment in what a change would take is not the one that we wrote.
  if (holdsComment(doc, value === null ? item.start : item.valueStart, item.end)) return ok({ state: 'other' });
  const next = value === null ? cut(text, removedRuns(doc, box, at, item))
    : `${text.slice(0, item.valueStart)}${value}${text.slice(item.end)}`;
  const done = verified(doc, next, syntax, changedValue(plain, target, at, value));
  if (!done.ok) return done;
  return ok('state' in done.value ? done.value : { bytes: done.value });
}

function removal(bytes: Buffer, target: Target, syntax: Syntax): Result<Removal> {
  const done = change(bytes, target, null, syntax);
  if (!done.ok) return done;
  return ok('bytes' in done.value ? { state: 'removed', bytes: done.value.bytes } : done.value);
}

function replacement(bytes: Buffer, target: Target, value: string, syntax: Syntax): Result<Replacement> {
  const done = change(bytes, target, value, syntax);
  if (!done.ok) return done;
  return ok('bytes' in done.value ? { state: 'replaced', bytes: done.value.bytes, text: value } : done.value);
}

/** Take out the member `name` if its value is `old`. The objects on the path stay. */
export function removeMember(
  bytes: Buffer, path: readonly string[], name: string, old: string, syntax: Syntax = 'json',
): Result<Removal> {
  return removal(bytes, { path, name, value: old }, syntax);
}

/** Take out the one element that is equal to `old`. */
export function removeElement(
  bytes: Buffer, path: readonly string[], old: string, syntax: Syntax = 'json',
): Result<Removal> {
  return path.length === 0 ? err('BAD_INPUT') : removal(bytes, { path, name: null, value: old }, syntax);
}

/** Put `value` where the member `name` has the value `old`. */
export function replaceMember(
  bytes: Buffer, path: readonly string[], name: string, old: string, value: string, syntax: Syntax = 'json',
): Result<Replacement> {
  return replacement(bytes, { path, name, value: old }, value, syntax);
}

/** Put `value` in the place of the one element that is equal to `old`. */
export function replaceElement(
  bytes: Buffer, path: readonly string[], old: string, value: string, syntax: Syntax = 'json',
): Result<Replacement> {
  return path.length === 0 ? err('BAD_INPUT') : replacement(bytes, { path, name: null, value: old }, value, syntax);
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
export function ownFolder(folder: string): Result<BigIntStats | undefined> {
  const stat = statPath(folder);
  if (!stat.ok || stat.value === undefined) return stat;
  const own = stat.value.isDirectory() && system.isOwn(stat.value) &&
    system.modeBits(stat.value, 0o022) === 0;
  return own ? stat : err('UNTRUSTED_FILE');
}

/** The real path of a folder. A link above it is followed here, and the caller checks that the answer stays. */
function realFolder(folder: string): string | undefined {
  try {
    return system.realPath(folder);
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
function openFile(path: string, recover?: (path: string) => boolean): Result<Opened | { readonly state: FileRefusal }> {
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
  let read = readUserFile(target, MAX_BYTES);
  if (!read.ok && read.error.code === 'UNTRUSTED_FILE' && recover?.(target) === true) read = readUserFile(target, MAX_BYTES);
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
  const opened = openFile(path, target => options.create === true && repairPublishedFile(target, MAX_BYTES, found => {
    const added = addition(Buffer.from(EMPTY_FILE));
    return added.ok && added.value.state === 'inserted' && found.equals(added.value.bytes) && options.mayWrite?.() !== false;
  }));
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
      if (made !== undefined) {
        const current = inspectPrivate(backup, 'file');
        if (!current.ok || !sameFileVersion(current.value, made)) {
          made = undefined;
          return err('CONCURRENT_CHANGE');
        }
      } else if (!kept) {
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
 * file was read, parsed, and holds nothing of ours. So a person whose settings file is gone, broken or can not be read
 * keeps the backup.
 */
export function removeBackup(
  path: string, holdsOurs: (bytes: Buffer) => boolean, syntax: Syntax = 'json',
): Result<'removed' | 'absent' | 'kept'> {
  const present = statPath(`${path}${BACKUP_SUFFIX}`);
  if (present.ok && present.value === undefined) return ok('absent');
  const opened = openFile(path);
  if (!opened.ok || 'state' in opened.value) return ok('kept');
  const { target, file } = opened.value;
  if (file === undefined || 'state' in documentOf(file.bytes, syntax) || holdsOurs(file.bytes)) return ok('kept');
  const backup = `${target}${BACKUP_SUFFIX}`;
  if (!inspectPrivate(backup, 'file').ok) return ok('kept');
  const removed = removePrivate(backup);
  return removed.ok ? ok('removed') : removed;
}
