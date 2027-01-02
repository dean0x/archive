import { createHash } from 'node:crypto';
import { readSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { AgentKey, ErrorCode, Result } from '@internal/contract';
import { statPath, withSourceHandle } from '../fsx.js';
import { readBlocks, sessionHead, sessionRanges } from './aider-history.js';
import type { AiderBlocks, SessionRange } from './aider-history.js';
import { MAX_DOCUMENT_BYTES, documentRead, readStable } from './document.js';
import type { FormRow, FormSource, ProjectPlaces, ProjectScope, Refusal } from './form.js';
import { cacheDigest } from './identity.js';
import { gitQuestions, realFolders } from './project-git.js';
import type { GitQuestions } from './project-git.js';
import type { ListLimits, ListedSession, Listing, SessionHead } from './readers.js';
import { withoutListedFences } from './rows.js';

/**
 * The reader of the history file of Aider. Each work folder of a project has its own file, `.aider.chat.history.md`, and
 * Aider only adds to it. It holds all sessions of that folder, with no id and with a local time in the start line only.
 * No other file of Aider is read, and no setting of a project says where a file is. A file that Git tracks, a link and a
 * file of another repository are not read, because anyone could give them to the person.
 */

export const AIDER_READER = 'aider-2';
export const AIDER_HISTORY = '.aider.chat.history.md';
/** A file that Aider writes during a read is read again at most this often. */
const READ_TRIES = 3;
const ID_LABEL = 'aider-session';

const historyOf = (folder: string): string => join(folder, AIDER_HISTORY);

/** The files to look at for new work. Git is asked nothing. */
export const aiderWatched = (_places: readonly string[], folders: readonly string[]): readonly string[] =>
  folders.map(historyOf);

function refusalOf(git: GitQuestions, folder: string, found: BigIntStats): Refusal | undefined {
  if (!found.isFile() || found.nlink !== 1n) return 'linked';
  // Another repository at the path of an old work folder has its own root.
  const owner = git.placeOwner(folder);
  if (owner === undefined) return 'no-answer';
  if (owner !== 'this-project') return 'outside';
  const tracked = git.tracked(folder, AIDER_HISTORY);
  if (tracked === undefined) return 'no-answer';
  return tracked ? 'tracked' : undefined;
}

/** The history files of one project: the one in the root of each work folder. */
export function aiderPlaces(_places: readonly string[], scope: ProjectScope): Result<ProjectPlaces> {
  const folders = realFolders(scope);
  const git = gitQuestions(scope, folders);
  const places: string[] = [];
  const refused: { readonly folder: string; readonly reason: Refusal }[] = [];
  for (const folder of folders) {
    const path = historyOf(folder);
    const found = statPath(path);
    if (found.ok && found.value === undefined) continue;
    const held = statPath(folder);
    // A work folder that is a file now has no history file.
    if (held.ok && held.value?.isDirectory() !== true) continue;
    const reason = found.ok && found.value !== undefined ? refusalOf(git, folder, found.value) : 'no-answer';
    if (reason === undefined) places.push(path);
    else refused.push({ folder, reason });
  }
  const unread: ErrorCode | undefined = refused.some(one => one.reason === 'no-answer') ? 'GIT_FAILED' : undefined;
  return ok({ places, refused, ...(unread === undefined ? {} : { unread }) });
}

/** What the listing read of a session, so that nothing else reads the whole file again. */
interface AiderFacts {
  readonly from: number;
  readonly length: number;
  readonly digest: string;
  readonly closed: boolean;
  readonly folder: string;
  /** The start in the zone of this machine. */
  readonly startedAt: string;
  /** The earlier one of the start in the zone of this machine and in UTC, as a container writes UTC. */
  readonly earliestAt: string;
  readonly version: string | null;
}

type AiderSession = ListedSession & { readonly aider: AiderFacts };

const factsOf = (session: ListedSession): AiderFacts | undefined =>
  ('aider' in session ? (session as AiderSession).aider : undefined);

const digestOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('base64url');

/** The two readings of the time of a start line, or undefined for a date that does not exist. */
function startTimes(stamp: string): Pick<AiderFacts, 'startedAt' | 'earliestAt'> | undefined {
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = stamp.split(/[- :]/u).map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  // A date that does not exist rolls over to another one.
  if (utc.toISOString().slice(0, 19) !== stamp.replace(' ', 'T')) return undefined;
  const local = new Date(year, month - 1, day, hour, minute, second);
  return { startedAt: local.toISOString(), earliestAt: new Date(Math.min(local.getTime(), utc.getTime())).toISOString() };
}

function readHistory(path: string): ReturnType<typeof readStable> {
  let read = readStable(path, MAX_DOCUMENT_BYTES);
  for (let tries = 1; tries < READ_TRIES && !read.ok && read.error.code === 'CONCURRENT_CHANGE'; tries += 1) {
    read = readStable(path, MAX_DOCUMENT_BYTES);
  }
  return read;
}

const startsWith = (bytes: Buffer, start: Buffer): boolean =>
  bytes.length >= start.length && bytes.subarray(0, start.length).equals(start);

interface History {
  readonly path: string;
  readonly folder: string;
  /** True for the main checkout. It only sets the order of the files: no id holds a folder. */
  readonly main: boolean;
}

/** The main checkout holds the Git folder of the project. A linked work folder has a file in that place. */
function historyAt(path: string): History {
  const folder = dirname(path);
  const git = statPath(join(folder, NAMES.gitDir));
  return { path, folder, main: git.ok && git.value?.isDirectory() === true };
}

/** The main checkout first, then by path. */
const inOrder = (a: History, b: History): number => Number(b.main) - Number(a.main) || (a.path < b.path ? -1 : 1);

/** The text of one session where it was found. */
interface Found {
  readonly file: History;
  readonly range: SessionRange;
  readonly bytes: Buffer;
}

/** The text without the line ends after its last line. */
function bare(bytes: Buffer): Buffer {
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === 10 || bytes[end - 1] === 13)) end -= 1;
  return bytes.subarray(0, end);
}

/** One text is the start of the other one: a copy, or the same session before it grew. */
const isOneSession = (a: Buffer, b: Buffer): boolean => startsWith(a, bare(b)) || startsWith(b, bare(a));

/**
 * The id of a session: its start time and a keyed digest of the text that names it. It holds no folder and no place in
 * a file, so a copy and a moved work folder give the same id. Only a text that differs from an earlier one with the
 * same digest has its number in the digest too.
 */
function idOf(key: Buffer, stamp: string, head: Buffer, number: number): string {
  const parts = [ID_LABEL, head.toString('base64'), ...(number === 0 ? [] : [String(number + 1)])];
  return `${stamp}/${cacheDigest(key, parts)}`;
}

function sessionOf(id: string, { file, range, bytes }: Found): AiderSession | undefined {
  const times = startTimes(range.stamp);
  if (times === undefined) return undefined;
  const blocks = readBlocks(bytes, range.closed);
  if (!blocks.items.some(item => item.type === 'prompt' || item.type === 'answer')) return undefined;
  const digest = digestOf(bytes);
  return {
    id,
    // A later start line closes the session, which gives its last blocks.
    files: [{
      path: file.path, name: 'main', place: file.path, size: bytes.length, mtimeMs: Date.parse(times.startedAt),
      signal: `${digest}:${range.closed ? 'closed' : 'open'}`,
    }],
    aider: {
      from: range.from, length: bytes.length, digest, closed: range.closed, folder: file.folder, version: blocks.version,
      ...times,
    },
  };
}

/**
 * The sessions of the history files, each file read one time. Texts with one id of which one is the start of the other
 * are one session, and the longer one is listed. Texts that differ are each listed, in the order of their files and of
 * their places in a file. A file that can not be read leaves the list with a part missing.
 */
export function listAiderSessions(places: readonly string[], limits: ListLimits, key?: Buffer): Result<Listing> {
  if (key === undefined) return err('BAD_INPUT');
  /** For each id of a first text: the texts that differ, in the order of their numbers. */
  const named = new Map<string, { readonly head: Buffer; readonly texts: Found[] }>();
  let unread: ErrorCode | undefined;
  for (const file of places.map(historyAt).toSorted(inOrder)) {
    const read = readHistory(file.path);
    if (!read.ok) {
      unread = read.error.code;
      // Without the file of the main checkout, another text of the same second would take the id of its session. A
      // later round reads it, unless it is too large for each round.
      if (file.main && unread !== 'INPUT_TOO_LARGE') break;
      continue;
    }
    const { bytes } = read.value;
    for (const range of sessionRanges(bytes)) {
      const found: Found = { file, range, bytes: bytes.subarray(range.from, range.to) };
      const head = sessionHead(found.bytes, range.closed);
      if (head === undefined) continue;
      const first = idOf(key, range.stamp, head, 0);
      const held = named.get(first);
      if (held === undefined) {
        named.set(first, { head, texts: [found] });
        continue;
      }
      const at = held.texts.findIndex(one => isOneSession(one.bytes, found.bytes));
      if (at < 0) held.texts.push(found);
      else if (found.bytes.length > (held.texts[at] as Found).bytes.length) held.texts[at] = found;
    }
  }
  const sessions = [...named.values()].flatMap(({ head, texts }) =>
    texts.flatMap((found, number) => sessionOf(idOf(key, found.range.stamp, head, number), found) ?? []));
  const latest = sessions.toSorted((a, b) => (b.files[0]?.mtimeMs ?? 0) - (a.files[0]?.mtimeMs ?? 0));
  return ok({
    sessions: latest.slice(0, limits.files), limited: latest.length > limits.files,
    // A text of one id can be in a file that was not read, so no listed session is then whole.
    ...(unread === undefined ? {} : { unread, partial: true }),
  });
}

/** The start of a session, from the listing. Nothing is read. */
export function readAiderHead(session: ListedSession): Result<SessionHead> {
  const facts = factsOf(session);
  if (facts === undefined) return err('BAD_INPUT');
  return ok({ nativeId: session.id, folder: facts.folder, startedAt: facts.earliestAt, parents: [] });
}

/** The bytes of one session. A file that is shorter now has changed. */
function readRange(path: string, from: number, length: number): Result<Buffer> {
  const read = withSourceHandle(path, fd => {
    const bytes = Buffer.allocUnsafe(length);
    let count = 0;
    while (count < length) {
      const got = readSync(fd, bytes, count, length - count, from + count);
      if (got <= 0) break;
      count += got;
    }
    return count === length ? ok(bytes) : err('CONCURRENT_CHANGE');
  });
  return !read.ok && read.error.code === 'NOT_FOUND' ? err('CONCURRENT_CHANGE') : read;
}

/** The rows of the blocks of one session. Each has the time of the start line, which has no zone. */
function rowsOf({ items }: AiderBlocks, folder: string, startedAt: string): readonly FormRow[] {
  const base = {
    nativeId: null, part: 0, time: { at: startedAt, exact: false }, sub: null, replaces: null, imported: false,
  } as const;
  /**
   * The turn in which a cut of the text of a listed file found no end. Its later text is a part of it, also a line with
   * the mark of a prompt and what follows it, until a notice of the program stands before a prompt.
   */
  let cut: number | undefined;
  return items.flatMap((item): readonly FormRow[] => {
    switch (item.type) {
      case 'prompt':
        return item.turn === cut ? [] : [{ ...base, type: 'prompt', text: item.text, mark: item.mark }];
      case 'note': return [{ ...base, type: 'note', text: item.text }];
      case 'reasoning': return [{ ...base, type: 'dropped', what: 'reasoning' }];
      case 'answer': {
        if (item.turn === cut) return [];
        const kept = withoutListedFences(item.text, folder);
        if (kept.open) cut = item.turn;
        return [{ ...base, type: 'answer', text: kept.text }];
      }
      default: {
        const unreachable: never = item;
        return unreachable;
      }
    }
  });
}

/** The source of one session. It reads only the bytes of that session, and only if they are the listed ones. */
export function aiderSource(agent: AgentKey, session: ListedSession): Result<FormSource> {
  const facts = factsOf(session);
  const [file] = session.files;
  if (facts === undefined || file === undefined) return err('BAD_INPUT');
  return ok({
    session: {
      agent, way: 'reader', nativeId: session.id, folder: facts.folder,
      startedAt: { at: facts.startedAt, exact: false }, productVersion: facts.version, gitBranch: null, copyOf: null,
      parent: null,
    },
    reader: AIDER_READER,
    open() {
      const bytes = readRange(file.path, facts.from, facts.length);
      if (!bytes.ok) return bytes;
      if (digestOf(bytes.value) !== facts.digest) return err('CONCURRENT_CHANGE');
      const blocks = readBlocks(bytes.value, facts.closed);
      const rows = rowsOf(blocks, facts.folder, facts.startedAt);
      return ok(documentRead({ size: 0, mtimeMs: file.mtimeMs }, {
        items: rows.length,
        item: index => ({ rows: rows.slice(index, index + 1), partial: blocks.pending }),
      }));
    },
  });
}
