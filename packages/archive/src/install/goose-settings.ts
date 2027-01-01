import { isUtf8 } from 'node:buffer';
import { join } from 'node:path';
import { SETTINGS_PATHS, XDG_CONFIG_HOME } from '../agents/settings-places.js';
import { isHomePath } from '../agents/table.js';
import { readGuarded } from './text-insert.js';

/**
 * Can Goose write its settings file new without a loss for the person? Goose does that when it finds a plugin folder
 * that is not in the file, also ours. The write loses each comment. From a file that it can not parse it keeps no
 * setting, and from a map `plugins` in another form it keeps no choice. So only the plain block form that Goose writes
 * itself is safe, and each case that is not clear is `form`. No text of the file goes out.
 */

/** Why that write can cost the person something. */
export type SettingsRisk = 'comment' | 'unreadable' | 'form' | 'absent';
export type SettingsCheck = 'safe' | SettingsRisk;

const MAX_LEVELS = 32;
/** A YAML reader takes no longer key on one line. */
const MAX_KEY = 1000;
/** The tab, the BOM, and the controls and other signs that a YAML reader refuses or takes as a line end. */
const REFUSED = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/u;
/** A YAML reader can take a plain key of these as something else than a text. */
const WORDS: ReadonlySet<string> = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n']);
const SINGLE_QUOTED = /^'[^']*(?:''[^']*)*'/u;
/** Only these escapes. A `\u` of half a character is refused by a YAML reader. */
const DOUBLE_QUOTED = /^"[^"\\]*(?:\\(?:[\\"/nrt0]|x[0-9A-Fa-f]{2}|u(?![Dd][89A-Fa-f])[0-9A-Fa-f]{4})[^"\\]*)*"/u;
const QUOTED_KEY = /^(?:'[^'\\]*(?:''[^'\\]*)*'|"[^"\\]*")/u;
const BLOCK_HEAD = /^[|>][-+]?$/u;
const NO_PLAIN_START = /^(?:[[\]{},&*!|>'"%@`]|[-?:](?: |$))/u;

const spacesAt = (text: string, from = 0): number => {
  let at = from;
  while (text[at] === ' ') at += 1;
  return at - from;
};

/** Without the spaces at the end. A pattern for that takes too long on a long run of spaces. */
const trimmed = (text: string): string => {
  let end = text.length;
  while (text[end - 1] === ' ') end -= 1;
  return text.slice(0, end);
};

const isWhole = (pattern: RegExp, text: string): boolean => pattern.exec(text)?.[0].length === text.length;

/** A value on the line of its key or of its `-`. */
const isValue = (text: string): boolean => text === '[]' || text === '{}' || BLOCK_HEAD.test(text) ||
  isWhole(SINGLE_QUOTED, text) || isWhole(DOUBLE_QUOTED, text) ||
  (!NO_PLAIN_START.test(text) && !text.includes(': ') && !text.endsWith(':'));

interface Pair {
  /** Without its quotes. */
  readonly key: string;
  /** The text after the `:`. Empty when there is none. */
  readonly value: string;
}

/** A line `key:` or `key: value`, or `undefined` when the text is no such line. */
function pairOf(text: string): Pair | undefined {
  const quoted = QUOTED_KEY.exec(text)?.[0];
  if (quoted !== undefined) {
    const rest = text.slice(quoted.length);
    if (quoted.length > MAX_KEY || (rest !== ':' && !rest.startsWith(': '))) return undefined;
    const inner = quoted.slice(1, -1);
    const key = quoted.startsWith("'") ? inner.replaceAll("''", "'") : inner;
    return { key, value: rest.slice(1 + spacesAt(rest, 1)) };
  }
  if (!/^[\p{L}_/]/u.test(text)) return undefined;
  const colon = text.indexOf(': ');
  if (colon < 0 && !text.endsWith(':')) return undefined;
  const key = text.slice(0, colon < 0 ? -1 : colon);
  if (key.endsWith(' ') || key.length > MAX_KEY || WORDS.has(key.toLowerCase())) return undefined;
  return { key, value: colon < 0 ? '' : text.slice(colon + 1 + spacesAt(text, colon + 1)) };
}

/** What a map is: the top of the file, the map `plugins` at the top, one plugin of it, or any other. */
type Role = 'top' | 'plugins' | 'plugin' | 'other';

interface Level {
  readonly indent: number;
  readonly role: Role;
  /** The keys of a map. A list has none. */
  readonly keys: Set<string> | undefined;
}

/** The last line was a key with nothing after it, so a map or a list can come below it. */
interface Open {
  /** The role of that map. */
  readonly role: Role;
  /** It must come. */
  readonly needed: boolean;
}

/** A block text runs. */
interface Block {
  /** The column of the key or the `-` that has it. */
  readonly column: number;
  /** The indent of its text, from the first line that is not empty. */
  indent?: number;
  /** A line of spaces came before that line. */
  spaced: boolean;
}

/** What a key with this value opens below it, or `false` when the key or the value is not allowed here. */
function below(role: Role, { key, value }: Pair): Open | false {
  if (role === 'top' && key === 'plugins') {
    return value === '' || value === '{}' ? { role: 'plugins', needed: false } : false;
  }
  if (role === 'plugins') return value === '' ? { role: 'plugin', needed: true } : false;
  if (role === 'plugin' && !(key === 'enabled' && (value === 'true' || value === 'false'))) return false;
  return value === '' || isValue(value) ? { role: 'other', needed: false } : false;
}

/** Is the text in the plain block form, with a map `plugins` that Goose keeps? One pass, line by line. */
function isPlainBlock(text: string): boolean {
  const levels: Level[] = [];
  let open: Open | undefined;
  let block: Block | undefined;
  const enter = (indent: number, role: Role, list: boolean): boolean =>
    levels.push({ indent, role, keys: list ? undefined : new Set() }) <= MAX_LEVELS;

  for (const line of text.split('\n')) {
    const indent = spacesAt(line);
    const empty = indent === line.length;
    if (block !== undefined) {
      if (block.indent === undefined) {
        if (empty) {
          block.spaced ||= indent > 0;
          continue;
        }
        if (block.spaced) return false;
        if (indent > block.column) {
          block.indent = indent;
          continue;
        }
      } else if (empty || indent >= block.indent) {
        continue;
      } else if (indent > block.column) {
        return false;
      }
      block = undefined;
    }
    if (empty) continue;

    const body = trimmed(line.slice(indent));
    const item = body === '-' || body.startsWith('- ');
    if (levels.length === 0) {
      if (indent !== 0) return false;
      enter(0, 'top', false);
    }
    const last = levels.at(-1);
    // A list can be at the indent of its key. All else below a key is deeper than it.
    if (last !== undefined && (indent > last.indent || (item && indent === last.indent && open !== undefined))) {
      if (open === undefined || (item && open.role !== 'other') || !enter(indent, open.role, item)) return false;
    } else {
      if (open?.needed === true) return false;
      while ((levels.at(-1)?.indent ?? 0) > indent) levels.pop();
      // A list at the indent of its key ends with the next key of that map.
      if (!item && levels.at(-1)?.keys === undefined && levels.at(-2)?.indent === indent) levels.pop();
    }
    open = undefined;

    let level = levels.at(-1);
    if (level === undefined || level.indent !== indent || (level.keys === undefined) !== item) return false;
    let content = body;
    if (item) {
      const gap = 1 + spacesAt(body, 1);
      content = body.slice(gap);
      if (content === '' || content === '-' || content.startsWith('- ')) return false;
      if (pairOf(content) === undefined) {
        if (!isValue(content)) return false;
        if (BLOCK_HEAD.test(content)) block = { column: indent, spaced: false };
        continue;
      }
      // `- key: value`: the map of this element starts at the column of its first key.
      if (!enter(indent + gap, 'other', false)) return false;
      level = levels.at(-1);
    }

    const pair = pairOf(content);
    if (level?.keys === undefined || pair === undefined || level.keys.has(pair.key)) return false;
    level.keys.add(pair.key);
    const next = below(level.role, pair);
    if (next === false) return false;
    if (pair.value === '') open = next;
    else if (BLOCK_HEAD.test(pair.value)) block = { column: level.indent, spaced: false };
  }
  return open?.needed !== true;
}

/** The answer for the bytes of one settings file. */
export function judgeGooseSettings(bytes: Buffer): SettingsCheck {
  // A `#` in a text is no comment, but this does not try to know that.
  if (bytes.includes('#')) return 'comment';
  if (!isUtf8(bytes)) return 'form';
  const text = bytes.toString('utf8').replaceAll('\r\n', '\n');
  return !REFUSED.test(text) && isPlainBlock(text) ? 'safe' : 'form';
}

/**
 * The settings files that a Goose of this person can read, or `undefined` when a variable names no home path. With no
 * GOOSE_PATH_ROOT, a Goose can start with another XDG_CONFIG_HOME than this run has, or with none.
 */
function settingsFiles(env: NodeJS.ProcessEnv, home: string): readonly string[] | undefined {
  // Goose takes an empty value as no value.
  const set = (name: string): string | undefined => env[name] === '' ? undefined : env[name];
  const moved = set(SETTINGS_PATHS.goose.moves[0].variable);
  if (moved !== undefined) return isHomePath(moved) ? [join(moved, 'config', 'config.yaml')] : undefined;
  const xdg = set(XDG_CONFIG_HOME);
  if (xdg !== undefined && !isHomePath(xdg)) return undefined;
  const folders = [...xdg === undefined ? [] : [xdg], join(home, '.config')];
  return folders.map(folder => join(folder, 'goose', 'config.yaml'));
}

/**
 * `safe` when one of those files is there and each one that is there is safe. With none, `absent`: the file that Goose
 * has can be in another place. It reads them and changes nothing.
 */
export function checkGooseSettings(env: NodeJS.ProcessEnv, home: string): SettingsCheck {
  const files = settingsFiles(env, home);
  if (files === undefined) return 'unreadable';
  let answer: SettingsCheck = 'absent';
  for (const file of files) {
    const read = readGuarded(file);
    if (!read.ok) return 'unreadable';
    if (read.value.state === 'absent') continue;
    if (read.value.state !== 'read') return 'unreadable';
    answer = judgeGooseSettings(read.value.bytes);
    if (answer !== 'safe') return answer;
  }
  return answer;
}
