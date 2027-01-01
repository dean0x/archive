import { SESSION_PROGRAMS, namesSessionFile } from './late-output.js';
import { LISTED_FILE_DROP, LISTED_STEMS, PROSE_WORD, isSecretFilePath } from './secret-files.js';

/**
 * Rule 7 for the parts of a result. A diff, a search and a folder read give lines of files that no argument of the call
 * names. Each part of a listed file, or of a session file of an agent, becomes the marker, and the other parts stay. A
 * line that says which file follows stays. The cut runs before the redaction and the size cut, and on its own output it
 * changes nothing. It reads the lines one time, so its time is linear.
 */

// A text with none of these stems names no listed file and no session file.
const STEMS = new RegExp(
  [...LISTED_STEMS.map(stem => stem.replaceAll('.', String.raw`\.`)), SESSION_PROGRAMS.source].join('|'), 'iu');
// Color codes and `ESC[K`. They are out of the copy of a line that is tested.
const TERMINAL_CODES = /\u001b\[[0-9;]*[mK]/gu;
const ABSOLUTE_PATH = /^(?:[\\/]|[A-Za-z]:[\\/])/u;

const DIFF_START = /^diff --(?:git|cc|combined) /u;
const DIFF_NAME_LINE = /^(?:--- |\+\+\+ |(?:rename|copy) (?:from|to) )(.*)/u;
/** A line of the text of a diff. In a diff that is not listed it gets no other test. */
const DIFF_TEXT = /^[ +\-@\\]/u;
const COMMIT = /^commit (?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])/u;

const COLON_NUMBER = /:\d+:/u;
const DASH_NUMBER = /-\d+(?=-)/gu;
/** The most places of one line that can be the end of a path before `-<line>-`. */
const MAX_DASH_PLACES = 16;
// `<path>:<text>`, and `<revision>:<path>:<text>`, where a line number is no path. A path has no white space here, and
// a drive letter is a part of it.
const BARE_PATHS: readonly RegExp[] = [/^((?:[A-Za-z]:)?[^\s:]*):/u, /^([^\s:]+:(?!\d+:)[^\s:]+):/u];
const NUMBERED = /^\d+[:-]/u;

const FOUND_FILE = /^File: (.+)/u;
const FOUND_LINE = /^L\d+[:-]/u;
const FOLDER_FILE = /^--- (.+) ---$/u;
const FULL_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u;
const FOLDER_END = '--- End of content ---';

/** True if the line `at` is the first one after a part. */
type PartEnd = (lines: readonly string[], at: number) => boolean;

const lineAt = (lines: readonly string[], at: number): string => lines[at] ?? '';

const diffEnd: PartEnd = (lines, at) => DIFF_START.test(lineAt(lines, at)) || COMMIT.test(lineAt(lines, at));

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

type Listed = (path: string) => boolean;

/** The test of a path as it stands, and below the folder of the call, which a short path of a search stands in. */
function listedIn(folder: string): Listed {
  const names = (path: string): boolean => isSecretFilePath(path) || namesSessionFile(path);
  const folderNamed = SESSION_PROGRAMS.test(folder);
  return path => path !== '' && (folderNamed || STEMS.test(path)) &&
    (names(path) || (folder !== '' && !ABSOLUTE_PATH.test(path) && names(`${folder}/${path}`)));
}

/** True if the diff that starts at the line `at` names a listed file, in its first line or in a line above its text. */
function diffNamesListed(lines: readonly string[], at: number, listed: Listed): boolean {
  const rest = lineAt(lines, at).replace(DIFF_START, '');
  const half = (rest.length - 1) / 2;
  // A name with a space stands two times in the line with no mark between, so both halves are names too.
  const names = [rest, ...rest.split(/\s+/u), ...(rest[half] === ' ' ? [rest.slice(0, half), rest.slice(half + 1)] : [])];
  for (let next = at + 1; next < lines.length; next += 1) {
    const line = lineAt(lines, next);
    if (line.startsWith('@@') || diffEnd(lines, next)) break;
    const name = DIFF_NAME_LINE.exec(line)?.[1];
    if (name !== undefined) names.push(name.split('\t')[0] ?? '');
  }
  return names.map(name => name.replaceAll('"', '')).some(name => name !== '/dev/null' && listed(name));
}

interface FoundLine {
  readonly path: string;
  /** The line up to its text. */
  readonly place: string;
}

/** A line of a search that gives text of a listed file: with a line number, or else as `<path>:<text>`. */
function searchLine(line: string, listed: Listed): FoundLine | undefined {
  // `git grep` puts the revision before the path.
  const named = (path: string): boolean => listed(path) || listed(path.slice(path.lastIndexOf(':') + 1));
  const numbered = COLON_NUMBER.exec(line);
  if (numbered !== null) {
    const path = line.slice(0, numbered.index);
    if (named(path)) return { path, place: line.slice(0, numbered.index + numbered[0].length) };
  }
  let places = 0;
  for (const found of line.matchAll(DASH_NUMBER)) {
    const path = line.slice(0, found.index);
    if (named(path)) return { path, place: line.slice(0, found.index + found[0].length + 1) };
    places += 1;
    if (places === MAX_DASH_PLACES) break;
  }
  for (const form of BARE_PATHS) {
    const found = form.exec(line);
    const path = found?.[1] ?? '';
    const text = line.slice(found?.[0].length ?? line.length);
    // A word that also starts common names is a key of a YAML file where white space follows it.
    const prose = PROSE_WORD.test(path.slice(path.lastIndexOf(':') + 1)) && /^\s/u.test(text);
    if (text !== '' && !prose && named(path)) return { path, place: found?.[0] ?? '' };
  }
  return undefined;
}

/** The text with each part of a listed file as the marker. It gives an equal text if nothing is listed. */
export function withoutListedParts(text: string, folder: string): string {
  if (!SESSION_PROGRAMS.test(folder) && !STEMS.test(text.replaceAll(TERMINAL_CODES, ''))) return text;
  const listed = listedIn(folder);
  const raw = text.split('\n');
  const lines = raw.map(line => line.replaceAll(TERMINAL_CODES, '').replace(/\r$/u, ''));
  const out: string[] = [];
  // The end of the listed part that is open.
  let end: PartEnd | undefined;
  let inDiff = false;
  // The path of the search line that was cut last, if it is the last line of the output.
  let cutPath: string | undefined;

  const keep = (at: number): void => {
    out.push(raw[at] ?? '');
    cutPath = undefined;
  };
  const drop = (partEnd: PartEnd): void => {
    out.push(LISTED_FILE_DROP);
    cutPath = undefined;
    end = partEnd;
  };

  for (const [at, line] of lines.entries()) {
    if (end !== undefined) {
      if (!end(lines, at)) continue;
      end = undefined;
    }
    if (DIFF_START.test(line)) {
      inDiff = !diffNamesListed(lines, at, listed);
      keep(at);
      if (!inDiff) drop(diffEnd);
      continue;
    }
    const file = folderFile(line);
    // A heading of a folder read is tested also after a diff, which can be the text of a file before it.
    if (file !== undefined) {
      inDiff = false;
      keep(at);
      if (listed(file)) drop(folderEnd);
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
      drop(foundEnd);
      continue;
    }
    // A line that the cut wrote has no text left: it is the marker, or a place and the marker. It stays as it is, also
    // in a folder where each short path is listed.
    const read = line === LISTED_FILE_DROP ? undefined : searchLine(line, listed);
    const search = read !== undefined && line.slice(read.place.length) === LISTED_FILE_DROP ? undefined : read;
    // A path that stands alone, with numbered lines below it, is a heading, also if it reads as a search line. A line
    // that ends with the marker is none.
    const heading = !line.endsWith(LISTED_FILE_DROP) && NUMBERED.test(lineAt(lines, at + 1)) && listed(line);
    if (search === undefined) keep(at);
    else if (search.path !== cutPath) {
      out.push(`${search.place}${LISTED_FILE_DROP}`);
      cutPath = search.path;
    }
    if (heading) drop(headingEnd);
  }
  return out.join('\n');
}
