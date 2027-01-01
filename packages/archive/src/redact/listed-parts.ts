import { openKeyLabel } from './engine.js';
import { SESSION_PROGRAMS, namesSessionFile } from './late-output.js';
import { LISTED_FILE_DROP, LISTED_STEMS, PROSE_WORD, isSecretFilePath } from './secret-files.js';

/**
 * Rule 7 for the parts of a result. A diff, a search and a folder read give lines of files that no argument of the call
 * names. Each part of a listed file, or of a session file of an agent, becomes the marker, and the other parts stay. A
 * line that says which file follows stays. The cut runs before the redaction and the size cut, and on its own output it
 * changes nothing. It reads each line a fixed number of times, so its time is linear.
 */

// A text with none of these stems names no listed file and no session file.
const STEMS = new RegExp(
  [...LISTED_STEMS.map(stem => stem.replaceAll('.', String.raw`\.`)), SESSION_PROGRAMS.source].join('|'), 'iu');
// Color codes and `ESC[K`. They are out of the copy of a line that is tested.
const TERMINAL_CODES = /\u001b\[[0-9;]*[mK]/gu;
// What Gemini CLI and Qwen Code write before the first line of a shell result. It is out of the tested copy too.
const SHELL_PREFIX = /^Output(?: \(stdout and stderr combined\))?: /u;
const ABSOLUTE_PATH = /^(?:[\\/]|[A-Za-z]:[\\/])/u;

const DIFF_START = /^diff --(?:git|cc|combined) /u;
const DIFF_NAME_LINE = /^(?:--- |\+\+\+ |(?:rename|copy) (?:from|to) )(.*)/u;
/** A line of the text of a diff. In a diff that is not listed it gets no other test. A path can start with one `@`. */
const DIFF_TEXT = /^(?:[ +\-\\]|@@)/u;
/** A line that can be more text of a file, where the counts of the last hunk are used up. */
const MORE_TEXT = /^[ +\-\\@]/u;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;
/** An agent can cut the middle out of a long result, also in the middle of a line. It says so with one of these words. */
const CUT_OUT = /\b(?:truncated|omitted)\b/iu;
const COMMIT = /^commit (?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])/u;

// Git writes a name in quotes if it has a character that needs an escape. A quoted word with no escape is none of these.
const QUOTED = /"([^"\\]*(?:\\.[^"\\]*)*)("?)/gu;
const WHOLE_QUOTED = /^"[^"\\]*(?:\\.[^"\\]*)*"$/u;
const QUOTED_SEARCH = /^((?:[^\s:"]+:)?"[^"\\]*(?:\\.[^"\\]*)*")(?::\d+:|-\d+-|=\d+=|[:=-])/u;
const ESCAPE = /((?:\\[0-7]{3})+)|\\(.)/gu;
const ESCAPED: ReadonlyMap<string, string> = new Map(
  [['a', '\u0007'], ['b', '\b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['v', '\v']]);

const COLON_NUMBER = /:\d+:/u;
const DASH_NUMBER = /-\d+(?=-)/gu;
/** The most places of one line that can be the end of a path before `-<line>-`. */
const MAX_DASH_PLACES = 16;
// `<path>:<text>`, and `<revision>:<path>:<text>`, where a line number is no path. A path has no white space here, and
// a drive letter is a part of it.
const BARE_PATHS: readonly RegExp[] = [/^((?:[A-Za-z]:)?[^\s:]*):/u, /^([^\s:]+:(?!\d+:)[^\s:]+):/u];
/** A line below a heading: a found line, a context line, or a function line of `git grep -p`. */
const NUMBERED = /^\d+[:=-]/u;
/** A date or a time, which starts like a numbered line. */
const DATED = /^(?:\d{4}-\d\d-\d\d(?=[\sT:,]|$)|\d\d:\d\d(?::\d\d)?(?=[\s.,\]]))/u;
/** A path that starts after white space, so the line is a sentence. */
const PATH_IN_SENTENCE = /\s(?:[/~]|[A-Za-z]:[\\/])/u;

const FOUND_FILE = /^File: (.+)/u;
const FOUND_LINE = /^L\d+[:-]/u;
const FOLDER_FILE = /^--- (.+) ---$/u;
const FULL_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u;
const FOLDER_END = '--- End of content ---';

/** True if the line `at` is the first one after a part. */
type PartEnd = (lines: readonly string[], at: number) => boolean;

const lineAt = (lines: readonly string[], at: number): string => lines[at] ?? '';

/** The first line from `from` that ends a part, or the end of the text. */
function findEnd(lines: readonly string[], from: number, ends: PartEnd): number {
  let at = from;
  while (at < lines.length && !ends(lines, at)) at += 1;
  return at;
}

const diffBoundary: PartEnd = (lines, at) => DIFF_START.test(lineAt(lines, at)) || COMMIT.test(lineAt(lines, at));

/** The line after the last hunk of the diff text at `from`, or undefined if the counts of the hunks do not say it. */
function countedEnd(lines: readonly string[], from: number): number | undefined {
  let at = from;
  // The header lines.
  for (; !lineAt(lines, at).startsWith('@@'); at += 1) {
    if (at >= lines.length || diffBoundary(lines, at) || CUT_OUT.test(lineAt(lines, at))) return undefined;
  }
  // The lines of the old and of the new side that the open hunk still has.
  let old = 0;
  let fresh = 0;
  for (; at < lines.length && !diffBoundary(lines, at); at += 1) {
    const line = lineAt(lines, at);
    if (CUT_OUT.test(line)) return undefined;
    if (old > 0 || fresh > 0) {
      const mark = line.charAt(0);
      if (!['', ' ', '-', '+', '\\'].includes(mark)) return undefined;
      if (mark !== '+' && mark !== '\\') old -= 1;
      if (mark !== '-' && mark !== '\\') fresh -= 1;
      if (old < 0 || fresh < 0) return undefined;
    } else if (!line.startsWith('\\ No newline')) {
      const hunk = HUNK.exec(line);
      if (hunk === null) return MORE_TEXT.test(line) ? undefined : at;
      old = Number(hunk[1] ?? 1);
      fresh = Number(hunk[2] ?? 1);
    }
  }
  return at;
}

/** The first line after a listed diff. Where the counts are not clear, it goes on to the next diff or commit. */
const diffPartEnd = (lines: readonly string[], from: number): number =>
  countedEnd(lines, from) ?? findEnd(lines, from, diffBoundary);

/** An empty line, or a line that can be the next heading: numbered lines follow it. */
const headingEnd: PartEnd = (lines, at) => {
  const line = lineAt(lines, at);
  return line === '' || (line !== '--' && !NUMBERED.test(line) && NUMBERED.test(lineAt(lines, at + 1)));
};

const foundEnd: PartEnd = (lines, at) => lineAt(lines, at) === '---' && lineAt(lines, at + 1).startsWith('File: ');

/** The path of a heading of a folder read. Only a full path counts, so that a line such as `--- notes ---` does not. */
function folderFile(line: string): string | undefined {
  const path = FOLDER_FILE.exec(line)?.[1];
  return path !== undefined && FULL_PATH.test(path) ? path : undefined;
}

const folderEnd: PartEnd = (lines, at) =>
  lineAt(lines, at) === FOLDER_END || folderFile(lineAt(lines, at)) !== undefined;

/** The names that Git wrote with quotes in a text, as they are. The bytes of `\303\251` are UTF-8. */
function gitNames(text: string): string[] {
  return [...text.matchAll(QUOTED)]
    .filter(([, body = '', quote]) => quote !== '' && body.includes('\\'))
    .map(([, body = '']) => body.replaceAll(ESCAPE, (_escape, octal: string | undefined, letter: string) =>
      octal === undefined
        ? ESCAPED.get(letter) ?? letter
        : Buffer.from(octal.split('\\').slice(1).map(byte => Number.parseInt(byte, 8))).toString('utf8')));
}

type Listed = (path: string) => boolean;

/** The test of a path as it stands, and below the folder of the call, which a short path of a search stands in. */
function listedIn(folder: string): Listed {
  const names = (path: string): boolean => isSecretFilePath(path) || namesSessionFile(path);
  const folderNamed = SESSION_PROGRAMS.test(folder);
  return path => path !== '' && (folderNamed || STEMS.test(path)) &&
    (names(path) || (folder !== '' && !ABSOLUTE_PATH.test(path) && names(`${folder}/${path}`)));
}

/** True if the last component of a path can be a file name, so that words before a number are none. */
function canBeName(path: string): boolean {
  const start = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
  // White space before a path with no folder is the indent of the line.
  const name = (start === 0 ? path.trimStart() : path.slice(start)).trimEnd();
  if (/^\s|["`|]/u.test(name)) return false;
  return !/\s/u.test(name) || /\.\p{L}/u.test(name.split(/\s/u).at(-1) ?? '') || /\scopy(?:\s\d+)?$/u.test(name);
}

/** True if the diff that starts at the line `at` names a listed file, in its first line or in a line above its text. */
function diffNamesListed(lines: readonly string[], at: number, listed: Listed): boolean {
  const rest = lineAt(lines, at).replace(DIFF_START, '');
  const half = (rest.length - 1) / 2;
  // A name with a space stands two times in the line with no mark between, so both halves are names too.
  const names = [rest, ...rest.split(/\s+/u), ...(rest[half] === ' ' ? [rest.slice(0, half), rest.slice(half + 1)] : [])];
  const quoted = gitNames(rest);
  for (let next = at + 1; next < lines.length; next += 1) {
    const line = lineAt(lines, next);
    if (line.startsWith('@@') || diffBoundary(lines, next)) break;
    const name = DIFF_NAME_LINE.exec(line)?.[1];
    if (name === undefined) continue;
    names.push(name.split('\t')[0] ?? '');
    quoted.push(...gitNames(name));
  }
  return [...names.map(name => name.replaceAll('"', '')), ...quoted].some(name => name !== '/dev/null' && listed(name));
}

interface FoundLine {
  readonly path: string;
  /** The line up to its text. */
  readonly place: string;
}

/** A line of a search that gives text of a listed file: with a line number, or else as `<path>:<text>`. */
function searchLine(line: string, listed: Listed): FoundLine | undefined {
  // `git grep` puts the revision before the path.
  const named = (path: string): boolean =>
    canBeName(path) && (listed(path) || listed(path.slice(path.lastIndexOf(':') + 1)));
  const quoted = QUOTED_SEARCH.exec(line);
  const path = quoted?.[1] ?? '';
  if (quoted !== null && line.length > quoted[0].length && gitNames(path).some(listed)) return { path, place: quoted[0] };
  const numbered = COLON_NUMBER.exec(line);
  if (numbered !== null) {
    const before = line.slice(0, numbered.index);
    if (named(before)) return { path: before, place: line.slice(0, numbered.index + numbered[0].length) };
  }
  let places = 0;
  for (const found of line.matchAll(DASH_NUMBER)) {
    const before = line.slice(0, found.index);
    if (named(before)) return { path: before, place: line.slice(0, found.index + found[0].length + 1) };
    places += 1;
    if (places === MAX_DASH_PLACES) break;
  }
  for (const form of BARE_PATHS) {
    const found = form.exec(line);
    const bare = found?.[1] ?? '';
    const text = line.slice(found?.[0].length ?? line.length);
    // A word that also starts common names is a key of a YAML file where white space follows it.
    const prose = PROSE_WORD.test(bare.slice(bare.lastIndexOf(':') + 1)) && /^\s/u.test(text);
    if (text !== '' && !prose && named(bare)) return { path: bare, place: found?.[0] ?? '' };
  }
  return undefined;
}

/** True if a line starts with the path and then `-` or `=`, as a context line and a function line of a search do. */
const isLineOf = (line: string, path: string): boolean =>
  line.startsWith(path) && (line[path.length] === '-' || line[path.length] === '=');

/**
 * For each line, the listed path of a found line that it touches: only lines of the same path stand between them. One
 * pass goes down and one goes up, and each keeps one path.
 */
function touchedPaths(lines: readonly string[], reads: readonly (FoundLine | undefined)[]): (string | undefined)[] {
  const paths = new Array<string | undefined>(lines.length);
  const step = (open: string | undefined, at: number): string | undefined => {
    if (open !== undefined && isLineOf(lineAt(lines, at), open)) {
      paths[at] ??= open;
      return open;
    }
    // A found line has `:` after its path.
    return reads[at]?.place.endsWith(':') === true ? reads[at].path : undefined;
  };
  let open: string | undefined;
  for (let at = 0; at < lines.length; at += 1) open = step(open, at);
  open = undefined;
  for (let at = lines.length - 1; at >= 0; at -= 1) open = step(open, at);
  return paths;
}

/**
 * True if the line `at` is a path that stands alone, with numbered lines below it. `opens` is true if a block starts
 * there: at the first line, after an empty line and after a part.
 */
function isHeading(lines: readonly string[], at: number, opens: boolean, listed: Listed): boolean {
  const line = lineAt(lines, at).trimEnd();
  const isNumbered = (text: string): boolean => NUMBERED.test(text) && !DATED.test(text);
  // A line that ends with the marker is none.
  if (line.endsWith(LISTED_FILE_DROP) || !isNumbered(lineAt(lines, at + 1))) return false;
  if (WHOLE_QUOTED.test(line) && gitNames(line).some(listed)) return true;
  if (/^\d+:/u.test(line) || !canBeName(line) || !listed(line)) return false;
  if (/^\d+-/u.test(line)) return opens && !/\s/u.test(line);
  // `git grep --heading` puts no empty line between two files.
  return !/\s/u.test(line) || ((opens || isNumbered(lineAt(lines, at - 1))) && !PATH_IN_SENTENCE.test(line));
}

/** The text with each part of a listed file as the marker. It gives an equal text if nothing is listed. */
export function withoutListedParts(text: string, folder: string): string {
  if (!SESSION_PROGRAMS.test(folder) && !STEMS.test(text.replaceAll(TERMINAL_CODES, ''))) return text;
  const listed = listedIn(folder);
  const raw = text.split('\n');
  const shown = raw.map(line => line.replaceAll(TERMINAL_CODES, '').replace(/\r$/u, ''));
  const prefixes = shown.map(line => SHELL_PREFIX.exec(line)?.[0] ?? '');
  const lines = shown.map((line, at) => line.slice(prefixes[at]?.length));
  // A line that the cut wrote has no text left: it is the marker, or a place and the marker. The marker alone is no
  // search line, also in a folder where each short path is listed.
  const reads = lines.map(line => line === LISTED_FILE_DROP ? undefined : searchLine(line, listed));
  const touched = touchedPaths(lines, reads);
  const out: string[] = [];
  // The first line after the listed part that is open.
  let partEnd = 0;
  // The label of a private-key block that the removed text opens and does not close.
  let key: string | undefined;
  let inDiff = false;
  // The path of the search line that was cut last, if it is the last line of the output.
  let cutPath: string | undefined;

  const keep = (at: number): void => {
    out.push(raw[at] ?? '');
    cutPath = undefined;
  };
  const drop = (end: number): void => {
    out.push(LISTED_FILE_DROP);
    cutPath = undefined;
    partEnd = end;
  };

  for (const [at, line] of lines.entries()) {
    // Without its first line a key has no form that the redaction finds, so the cut goes on to its last line.
    if (at < partEnd || key !== undefined) {
      key = openKeyLabel(line, key);
      continue;
    }
    if (DIFF_START.test(line)) {
      // The marker directly below says that the part of this diff is cut.
      const cutBefore = lines[at + 1] === LISTED_FILE_DROP;
      const named = !cutBefore && diffNamesListed(lines, at, listed);
      inDiff = !cutBefore && !named;
      keep(at);
      if (named) drop(diffPartEnd(lines, at + 1));
      continue;
    }
    const file = folderFile(line);
    // A heading of a folder read is tested also after a diff, which can be the text of a file before it.
    if (file !== undefined) {
      inDiff = false;
      keep(at);
      if (listed(file)) drop(findEnd(lines, at + 1, folderEnd));
      continue;
    }
    if (inDiff && (DIFF_TEXT.test(line) || COMMIT.test(line))) {
      inDiff = !COMMIT.test(line);
      keep(at);
      continue;
    }
    const found = FOUND_FILE.exec(line)?.[1];
    if (found !== undefined && FOUND_LINE.test(lineAt(lines, at + 1)) && listed(found)) {
      keep(at);
      drop(findEnd(lines, at + 1, foundEnd));
      continue;
    }
    const read = reads[at];
    const near = touched[at];
    const search = near === undefined || near === read?.path ? read : { path: near, place: `${near}:` };
    const opens = at === 0 || prefixes[at] !== '' || lines[at - 1] === '' || out.at(-1) === LISTED_FILE_DROP;
    const heading = isHeading(lines, at, opens, listed);
    if (search === undefined || line.slice(search.place.length) === LISTED_FILE_DROP) keep(at);
    else {
      if (search.path !== cutPath || prefixes[at] !== '') out.push(`${prefixes[at]}${search.place}${LISTED_FILE_DROP}`);
      cutPath = search.path;
      key = openKeyLabel(line, undefined);
    }
    if (heading) drop(findEnd(lines, at + 1, headingEnd));
  }
  return out.join('\n');
}
