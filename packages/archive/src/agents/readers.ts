import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseAgentKey, parseJson } from '@internal/contract';
import type { AgentKey, ErrorCode, Result } from '@internal/contract';
import { isPlainPath, listSourceDir, readSourceFirstLine, statPath } from '../fsx.js';
import { AIDER_READER, aiderPlaces, aiderSource, aiderWatched, listAiderSessions, readAiderHead } from './aider.js';
import {
  CLINE_READER, clineBeside, clineSessions, clineSource, clineTooLarge, isClineDocument, readClineHead,
} from './cline.js';
import { CODEX_READER, codexSource, readCodexThread } from './codex.js';
import { crushPlaces, crushWatched } from './crush-places.js';
import { CRUSH_READER, crushSource, listCrushSessions, readCrushSession } from './crush.js';
import type { FolderOwner, FormSource, ProjectPlaces, ProjectScope } from './form.js';
import { GEMINI_READER, geminiBesideFiles, geminiSource, readGeminiSession } from './gemini.js';
import { GOOSE_READER, gooseSource, listGooseSessions, readGooseSession } from './goose.js';
import { KIMI_READER, kimiBesideFiles, kimiFile, kimiSource, readKimiSession } from './kimi.js';
import { OPENCODE_READER, listOpencodeSessions, opencodeSource, readOpencodeSession } from './opencode.js';
import { PI_READER, piSessionId, piSource, readPiSession } from './pi.js';
import { QWEN_READER, qwenFile, qwenSource, readQwenSession } from './qwen.js';
import { textOf } from './rows.js';
import { splitPlace } from './table.js';
import { fieldsOf } from './tools.js';

/**
 * For each agent with a reader: how to list its source files and group them to sessions, how to read the first facts
 * of a session, and how to make its source. The modules that start the worker do not load this list, so `table.ts`
 * does not import it.
 */

export interface ListLimits {
  /** The most levels below a place of an agent. */
  readonly depth: number;
  /** The most folders that one listing opens. */
  readonly folders: number;
  /** The most session files that one listing gives. */
  readonly files: number;
  /** For a database of this map, only the sessions that start after this second since 1970 are listed. */
  readonly since?: ReadonlyMap<string, number>;
}

/** The files of Kimi Code are the deepest ones: the project, the session, `agents`, the agent. */
export const LIST_LIMITS: ListLimits = Object.freeze({ depth: 5, folders: 10_000, files: 40_000 });
const MAX_FOLDER_ENTRIES = 100_000;

export interface ListedFile {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** The place that the file was listed from, as it was given: the part before its first `*`. */
  readonly place: string;
  /**
   * Set for a session in a file that other sessions share, a database or a history file of Aider: a text that changes
   * when the session changes. `path` is then that file, and `size` and `mtimeMs` are measures of the session alone.
   */
  readonly signal?: string;
}

export interface ListedSession {
  /** The id of the session as the names of its files give it. A parent is found by it. */
  readonly id: string;
  /** The first file of the session comes first. */
  readonly files: readonly ListedFile[];
  /** For a session of a database: its folder now, from its row. A session file says its first folder only. */
  readonly folder?: string;
  /** For a session of a database: true if its rows name each of its moves. */
  readonly moves?: true;
}

export interface Listing {
  readonly sessions: readonly ListedSession[];
  /** True if something was not listed: a limit was reached, or a folder could not be read. */
  readonly limited: boolean;
  /** Set if a database, a file or a folder of the places was not read, with the code of why. Its sessions are not known. */
  readonly unread?: ErrorCode;
  /** True if a listed session can be missing one of the databases or files that hold it. */
  readonly partial?: boolean;
}

/** What the start of a session says, and nothing else of it. */
export interface SessionHead {
  readonly nativeId: string;
  /** The first folder of the session. */
  readonly folder: string;
  readonly startedAt: string;
  /** The sessions that it comes from: the one that started it, and the one that it is a copy of. */
  readonly parents: readonly string[];
  /** Set if it names a parent in a form that gives no id, so that its origin is not known. */
  readonly unnamedParent?: true;
}

/** The parents of a session that names one at most. `named` is true if it names one, `id` is null if that gives no id. */
const oneParent = (named: boolean, id: string | null): Pick<SessionHead, 'parents' | 'unnamedParent'> =>
  (id !== null ? { parents: [id] } : { parents: [], ...(named ? { unnamedParent: true as const } : {}) });

export interface AgentReader {
  readonly agent: AgentKey;
  /** The `reader` of each source of this reader. A scan reads a stored session again when it changes. */
  readonly version: string;
  /** `key` is the key of the store, for a reader whose ids hold a keyed digest. */
  list(places: readonly string[], limits: ListLimits, key?: Buffer): Result<Listing>;
  head(session: ListedSession, key: Buffer): Result<SessionHead>;
  /** With `owner`, a reader of sessions that name their moves gives the rows of the project that reads. */
  source(session: ListedSession, key: Buffer, owner?: FolderOwner): Result<FormSource>;
  /** The name of the file that made `head` or `source` give `INPUT_TOO_LARGE`, else `undefined`. */
  tooLarge(session: ListedSession, key: Buffer): string | undefined;
  /** For a reader that reads the start of a session from files beside it too: those files, none of which is in `files`. */
  readonly besideFiles?: (session: ListedSession) => readonly string[];
  /**
   * For a reader of documents that their program writes again in place. Each read is from the start, so a look for new
   * work between the full scans reads none of them. A stored session that can not be read now stays counted as stored.
   */
  readonly inPlace?: true;
  /**
   * For a reader of a database or of another shared file: the files that a write to it changes. A look for new work
   * compares their size and times and opens none of them. A reader with `projectPlaces` gets the places of the table and
   * the known work folders, and asks Git nothing.
   */
  readonly watched?: (places: readonly string[], folders: readonly string[]) => readonly string[];
  /**
   * For a reader whose files or databases belong to one project each: those of this project, from the places of the
   * table, none for a row with no place. `list` then takes these places.
   */
  readonly projectPlaces?: (places: readonly string[], scope: ProjectScope) => Result<ProjectPlaces>;
}

export interface FileList {
  readonly files: readonly ListedFile[];
  /** True if something was not listed: a limit was reached, or a folder could not be read. */
  readonly limited: boolean;
  /** Set if a place, a folder or a name is there and could not be read, with the code of why. A limit sets none. */
  readonly unread?: ErrorCode;
}

const isAbsent = (cause: unknown): boolean =>
  cause instanceof Error && 'code' in cause && (cause.code === 'ENOENT' || cause.code === 'ENOTDIR');

/**
 * The list of a reader of files. It is never `partial`: Cline has one document for a session, and a read of each other
 * reader never says that it is whole. So a file that is not listed marks nothing.
 */
const fileListing = ({ limited, unread }: FileList, sessions: readonly ListedSession[]): Result<Listing> =>
  ok({ sessions, limited, ...(unread === undefined ? {} : { unread }) });

/**
 * The regular files below the places that `matches` accepts. A place itself may be a link, as the config folder of
 * Claude Code may be. A link below a place is never followed. A place with `*` takes each folder name there: only the
 * part before the first `*` may be a link. Names come in reverse order, so that a limit keeps the latest dated folders.
 */
export function listFiles(places: readonly string[], matches: (name: string) => boolean, limits: ListLimits): FileList {
  const files: ListedFile[] = [];
  let folders = 0;
  let limited = false;
  let unread: ErrorCode | undefined;
  const fault = (code: ErrorCode): void => {
    limited = true;
    unread ??= code;
  };
  const walk = (place: string, folder: string, depth: number, below: readonly string[]): void => {
    if (folders >= limits.folders) {
      limited = true;
      return;
    }
    folders += 1;
    const names = listSourceDir(folder, MAX_FOLDER_ENTRIES);
    if (!names.ok) {
      // Too many entries is a limit, and a folder that went away holds nothing.
      if (names.error.code === 'INPUT_TOO_LARGE') limited = true;
      else if (names.error.code !== 'NOT_FOUND') fault(names.error.code);
      return;
    }
    const [next, ...rest] = below;
    for (const name of names.value.toSorted().toReversed()) {
      if (next !== undefined && next !== '*' && next !== name) continue;
      const path = join(folder, name);
      const stat = statPath(path);
      // A name that no status is asked for, such as one with a line break, is skipped: no later read would differ.
      if (!stat.ok && isPlainPath(path)) fault(stat.error.code);
      if (!stat.ok || stat.value === undefined) continue;
      if (stat.value.isDirectory()) {
        if (depth + 1 < limits.depth) walk(place, path, depth + 1, rest);
        else limited = true;
      } else if (next === undefined && stat.value.isFile() && matches(name)) {
        if (files.length >= limits.files) {
          limited = true;
          return;
        }
        files.push({ path, name, place, size: Number(stat.value.size), mtimeMs: Number(stat.value.mtimeMs) });
      }
    }
  };
  for (const place of places) {
    const { folder, below } = splitPlace(place);
    let real: string;
    try {
      real = realpathSync(folder);
    } catch (cause) {
      if (!isAbsent(cause)) fault('IO_ERROR');
      continue;
    }
    walk(folder, real, 0, below);
  }
  return { files, limited, ...(unread === undefined ? {} : { unread }) };
}

const ROLLOUT = /^rollout-.*\.jsonl(?:\.zst)?$/u;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** The id of the thread, then the id of a revert file. */
const THREAD_FILE = new RegExp(`(${UUID})(_${UUID})?\\.jsonl(?:\\.zst)?$`, 'u');

const plainName = (name: string): string => (name.endsWith('.zst') ? name.slice(0, -'.zst'.length) : name);
const isRevert = (name: string): boolean => THREAD_FILE.exec(name)?.[2] !== undefined;
const order = (file: ListedFile): string => `${isRevert(file.name) ? 1 : 0}${file.name}`;

/** One entry for each thread. A file that is there twice, for example plain and compressed, is taken one time. */
function threads(files: readonly ListedFile[]): readonly ListedSession[] {
  const found = new Map<string, Map<string, ListedFile>>();
  for (const file of files) {
    const plain = plainName(file.name);
    const id = THREAD_FILE.exec(file.name)?.[1] ?? plain;
    const own = found.get(id) ?? new Map<string, ListedFile>();
    found.set(id, own);
    const present = own.get(plain);
    if (present === undefined || (present.name !== plain && file.name === plain)) own.set(plain, file);
  }
  return [...found].map(([id, own]) => ({ id, files: [...own.values()].toSorted((a, b) => (order(a) < order(b) ? -1 : 1)) }));
}

const codexReader = (agent: AgentKey): AgentReader => ({
  agent,
  version: CODEX_READER,
  list(places, limits) {
    const found = listFiles(places, name => ROLLOUT.test(name), limits);
    return fileListing(found, threads(found.files));
  },
  head(session, key) {
    const [first] = session.files;
    // A revert file says nothing about the first folder of its thread.
    if (first === undefined || isRevert(first.name)) return err('BAD_INPUT');
    const thread = readCodexThread(first.path, key);
    if (!thread.ok) return thread;
    const { nativeId, cwd, startedAt, parentId, forkedFrom } = thread.value;
    const parents = [...new Set([parentId, forkedFrom])].filter(id => id !== null && id !== nativeId);
    return ok({ nativeId, folder: cwd, startedAt, parents: parents as string[] });
  },
  source(session, key) {
    return codexSource({ files: session.files.map(file => file.path), key });
  },
  tooLarge(session, key) {
    return session.files.find(file => {
      if (!file.name.endsWith('.zst')) return false;
      const thread = readCodexThread(file.path, key);
      return !thread.ok && thread.error.code === 'INPUT_TOO_LARGE';
    })?.name;
  },
});

/**
 * One entry for each file. Two files with the same id, such as an id that the person chose in two projects, stay apart.
 */
function eachFile(files: readonly ListedFile[], idOf: (file: ListedFile) => string | undefined): readonly ListedSession[] {
  const ids = files.map(file => idOf(file) ?? file.path);
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return files.map((file, at) => {
    const id = ids[at] as string;
    return { id: counts.get(id) === 1 ? id : file.path, files: [file] };
  });
}

const piReader = (agent: AgentKey): AgentReader => ({
  agent,
  version: PI_READER,
  list(places, limits) {
    const found = listFiles(places, name => name.endsWith('.jsonl'), limits);
    return fileListing(found, eachFile(found.files, file => piSessionId(file.name)));
  },
  head(session, key) {
    const [file] = session.files;
    if (file === undefined) return err('BAD_INPUT');
    const header = readPiSession(file.path, key);
    if (!header.ok) return header;
    const { nativeId, cwd, startedAt, forked, parentId } = header.value;
    return ok({ nativeId, folder: cwd, startedAt, ...oneParent(forked, parentId) });
  },
  source(session, key) {
    const [file] = session.files;
    return file === undefined ? err('BAD_INPUT') : piSource({ file: file.path, key });
  },
  // No file of Pi is compressed, so no read refuses one for its size.
  tooLarge: () => undefined,
});

/** The files of each session folder, the one of the main agent first, then the ones of its subagents by their id. */
function kimiSessions(files: readonly ListedFile[]): readonly ListedSession[] {
  const folders = new Map<string, { readonly id: string; readonly files: ListedFile[] }>();
  for (const file of files) {
    const found = kimiFile(file.path);
    if (found === undefined) continue;
    const folder = folders.get(found.sessionFolder) ?? { id: found.nativeId, files: [] };
    folder.files.push({ ...file, name: found.agent === 'main' ? 'main' : `agent-${found.agent}.jsonl` });
    folders.set(found.sessionFolder, folder);
  }
  const counts = new Map<string, number>();
  for (const { id } of folders.values()) counts.set(id, (counts.get(id) ?? 0) + 1);
  const rank = (file: ListedFile): string => (file.name === 'main' ? '' : file.name);
  return [...folders].map(([folder, { id, files: held }]) => ({
    id: counts.get(id) === 1 ? id : folder,
    files: held.toSorted((a, b) => (rank(a) < rank(b) ? -1 : 1)),
  }));
}

const kimiReader = (agent: AgentKey): AgentReader => ({
  agent,
  version: KIMI_READER,
  besideFiles({ files: [file] }) {
    return file === undefined ? [] : kimiBesideFiles(file.path, file.place);
  },
  list(places, limits) {
    const found = listFiles(places, name => name === 'wire.jsonl', limits);
    return fileListing(found, kimiSessions(found.files));
  },
  head(session, key) {
    const [file] = session.files;
    if (file === undefined) return err('BAD_INPUT');
    const facts = readKimiSession(file.path, key, file.place);
    if (!facts.ok) return facts;
    const { nativeId, cwd, startedAt, forked, forkedFrom } = facts.value;
    return ok({ nativeId, folder: cwd, startedAt, ...oneParent(forked, forkedFrom) });
  },
  source(session, key) {
    const [file] = session.files;
    return file === undefined ? err('BAD_INPUT') : kimiSource({ files: session.files, place: file.place, key });
  },
  // No file of Kimi Code is compressed, so no read refuses one for its size.
  tooLarge: () => undefined,
});

/**
 * One entry for each session of a project. A session that is in its folder and in the archive folder is taken one time,
 * from its folder.
 */
function qwenSessions(files: readonly ListedFile[]): readonly ListedSession[] {
  const found = new Map<string, { readonly id: string; readonly file: ListedFile; readonly archived: boolean }>();
  for (const file of files) {
    const place = qwenFile(file.path);
    if (place === undefined) continue;
    const session = join(place.project, place.id);
    const held = found.get(session);
    if (held === undefined || (held.archived && !place.archived)) {
      found.set(session, { id: place.id, file, archived: place.archived });
    }
  }
  const counts = new Map<string, number>();
  for (const { id } of found.values()) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...found].map(([session, { id, file }]) => ({ id: counts.get(id) === 1 ? id : session, files: [file] }));
}

const qwenReader = (agent: AgentKey): AgentReader => ({
  agent,
  version: QWEN_READER,
  list(places, limits) {
    const found = listFiles(places, name => name.endsWith('.jsonl'), limits);
    return fileListing(found, qwenSessions(found.files));
  },
  head(session, key) {
    const [file] = session.files;
    if (file === undefined) return err('BAD_INPUT');
    const header = readQwenSession(file.path, key);
    if (!header.ok) return header;
    const { nativeId, cwd, startedAt, forkedFrom } = header.value;
    return ok({ nativeId, folder: cwd, startedAt, parents: forkedFrom === null ? [] : [forkedFrom] });
  },
  source(session, key) {
    const [file] = session.files;
    return file === undefined ? err('BAD_INPUT') : qwenSource({ file: file.path, key });
  },
  // No file of Qwen Code is compressed, so no read refuses one for its size.
  tooLarge: () => undefined,
});

/** The name of a session file holds only the start of the id, so the id is read from the header. */
function geminiSessionId(file: ListedFile): string | undefined {
  const line = readSourceFirstLine(file.path);
  const header = line.ok ? parseJson(line.value) : undefined;
  return header?.ok === true ? textOf(fieldsOf(header.value)?.['sessionId']) : undefined;
}

const geminiReader = (agent: AgentKey): AgentReader => ({
  agent,
  version: GEMINI_READER,
  besideFiles({ files: [file] }) {
    return file === undefined ? [] : geminiBesideFiles(file.path);
  },
  list(places, limits) {
    const found = listFiles(places, name => name.endsWith('.jsonl'), limits);
    return fileListing(found, eachFile(found.files, geminiSessionId));
  },
  head(session, key) {
    const [file] = session.files;
    if (file === undefined) return err('BAD_INPUT');
    const header = readGeminiSession(file.path, key);
    if (!header.ok) return header;
    const { nativeId, cwd, startedAt, parentId } = header.value;
    return ok({ nativeId, folder: cwd, startedAt, parents: parentId === null ? [] : [parentId] });
  },
  source(session, key) {
    const [file] = session.files;
    return file === undefined ? err('BAD_INPUT') : geminiSource({ file: file.path, key });
  },
  // No file of Gemini CLI is compressed, so no read refuses one for its size.
  tooLarge: () => undefined,
});

/** How the sessions of one database are listed and read. */
interface DatabaseSessions {
  readonly version: string;
  /** With `since`, only the sessions that start after this second. Only a reader with `projectPlaces` gets one. */
  list(path: string, most: number, since?: number): ReturnType<typeof listGooseSessions | typeof listOpencodeSessions>;
  head(path: string, id: string): Result<SessionHead>;
  /** `all` are the databases that hold the session, `path` is the first of them. */
  source(path: string, id: string, owner: FolderOwner | undefined, all: readonly string[]): Result<FormSource>;
}

/**
 * A reader of sessions in a database: each one is one file of the database with its own change signal. A session that
 * two databases hold has a file of each.
 */
const databaseReader = (agent: AgentKey, of: DatabaseSessions): AgentReader => ({
  agent,
  version: of.version,
  watched: places => places.flatMap(place => [place, `${place}-wal`]),
  list(places, limits) {
    const sessions = new Map<string, ListedSession>();
    let limited = false;
    let listedOne = false;
    let failure: Result<never> | undefined;
    for (const path of places) {
      const listed = of.list(path, limits.files - sessions.size, limits.since?.get(path));
      // One database that can not be read hides no other one.
      if (!listed.ok) {
        failure ??= listed;
        continue;
      }
      listedOne = true;
      for (const { id, signal, bytes, changedMs, ...more } of listed.value.sessions) {
        const file = { path, name: 'main', place: path, size: bytes, mtimeMs: changedMs, signal };
        const held = sessions.get(id);
        sessions.set(id, held === undefined ? { id, files: [file], ...more } : { ...held, files: [...held.files, file] });
      }
      limited ||= listed.value.limited;
    }
    if (failure !== undefined && !failure.ok) {
      if (!listedOne) return failure;
      return ok({ sessions: [...sessions.values()], limited: true, unread: failure.error.code, partial: true });
    }
    // Of more than one database, one with a part of its list can leave out a session that another one gives.
    return ok({ sessions: [...sessions.values()], limited, ...(limited && places.length > 1 ? { partial: true } : {}) });
  },
  head({ id, files: [file] }) {
    return file === undefined ? err('BAD_INPUT') : of.head(file.path, id);
  },
  source({ id, files }, _key, owner) {
    const [file] = files;
    return file === undefined ? err('BAD_INPUT') : of.source(file.path, id, owner, files.map(one => one.path));
  },
  // A database is not compressed, so no read refuses one for its size.
  tooLarge: () => undefined,
});

const gooseReader = (agent: AgentKey): AgentReader => databaseReader(agent, {
  version: GOOSE_READER,
  list: listGooseSessions,
  head(path, id) {
    const session = readGooseSession(path, id);
    if (!session.ok) return session;
    const { nativeId, cwd, startedAt, parent, copyOf, unnamedParent } = session.value;
    const parents = [...new Set([parent, copyOf])].flatMap(one => (one === null || one === nativeId ? [] : [one]));
    return ok({ nativeId, folder: cwd, startedAt, parents, ...(unnamedParent ? { unnamedParent: true as const } : {}) });
  },
  source: (file, id) => gooseSource({ file, id }),
});

const opencodeReader = (agent: AgentKey): AgentReader => databaseReader(agent, {
  version: OPENCODE_READER,
  list: listOpencodeSessions,
  head(path, id) {
    const session = readOpencodeSession(path, id);
    if (!session.ok) return session;
    const { cwd, startedAt, parent, copyOf, unnamedParent } = session.value;
    const parents = [...new Set([parent, copyOf])].flatMap(one => (one === null ? [] : [one]));
    return ok({ nativeId: id, folder: cwd, startedAt, parents, ...(unnamedParent ? { unnamedParent: true as const } : {}) });
  },
  source: (file, id, owner) => opencodeSource({ file, id, owner }),
});

/** Each project has its own database of Crush, so its places are those of the project. */
const crushReader = (agent: AgentKey): AgentReader => ({
  ...databaseReader(agent, {
    version: CRUSH_READER,
    list: listCrushSessions,
    head(path, id) {
      const session = readCrushSession(path, id);
      if (!session.ok) return session;
      const { nativeId, folder, startedAt, child, parent } = session.value;
      return ok({
        nativeId, folder, startedAt, ...oneParent(child, parent),
      });
    },
    source: (_path, id, _owner, files) => crushSource({ files, id }),
  }),
  projectPlaces: crushPlaces,
  watched: crushWatched,
});

const clineReader = (agent: AgentKey): AgentReader => ({
  agent,
  version: CLINE_READER,
  inPlace: true,
  list(places, limits) {
    const found = listFiles(places, isClineDocument, limits);
    return fileListing(found, clineSessions(found.files));
  },
  head: readClineHead,
  source: clineSource,
  tooLarge: clineTooLarge,
  besideFiles: clineBeside,
});

/** Each work folder of a project has its own history file of Aider. */
const aiderReader = (agent: AgentKey): AgentReader => ({
  agent,
  version: AIDER_READER,
  list: listAiderSessions,
  head: readAiderHead,
  source: session => aiderSource(agent, session),
  // A file over the limit is not listed, so no session of it is read.
  tooLarge: () => undefined,
  projectPlaces: aiderPlaces,
  watched: aiderWatched,
});

const READERS = [
  ['codex', codexReader], ['pi', piReader], ['kimi-code', kimiReader], ['qwen-code', qwenReader], ['gemini-cli', geminiReader],
  ['goose', gooseReader], ['opencode', opencodeReader], ['crush', crushReader], ['cline', clineReader], ['aider', aiderReader],
] as const;

export const AGENT_READERS: readonly AgentReader[] = Object.freeze(READERS.flatMap(([name, make]) => {
  const key = parseAgentKey(name);
  return key.ok ? [make(key.value)] : [];
}));
