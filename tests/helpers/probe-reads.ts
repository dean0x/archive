// What the probes of the readers share: how the sessions of a real program are listed and read into the store of a
// project, and what a test asks of the stored events and of the files of the program. All text is invented.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ArchiveEvent, ProjectRef, SessionId } from '@internal/contract';
import { expect } from 'vitest';
import { ingestSession } from '../../packages/archive/src/agents/ingest.js';
import { AGENT_READERS, LIST_LIMITS } from '../../packages/archive/src/agents/readers.js';
import type { AgentReader } from '../../packages/archive/src/agents/readers.js';
import { AGENT_TABLE, sessionPlaces } from '../../packages/archive/src/agents/table.js';
import type { AgentRow } from '../../packages/archive/src/agents/table.js';
import { checkActiveProject } from '../../packages/archive/src/project.js';
import { readSideFile } from '../../packages/archive/src/store/agent-file.js';
import { findHeader } from '../../packages/archive/src/store/headers.js';
import { pathsForHeader } from '../../packages/archive/src/store/paths.js';
import { repairAtStart } from '../../packages/archive/src/store/repair.js';
import { readState } from '../../packages/archive/src/store/state.js';
import { linearRunner } from './agent-session.js';
import type { Scratch } from './agent-scratch.js';
import { initializedRoot, unwrap } from './archive-project.js';
import type { FakeModel } from './fake-model.js';
import { runGit } from './git.js';
import { someFileHolds } from './probe-controls.js';
import { storedEvents } from './session-capture.js';

export interface Place {
  readonly agent: AgentRow['key'];
  /** The environment of the program, which also says where its sessions are. */
  readonly env: NodeJS.ProcessEnv;
  /** For a reader of the files of each project: the project in which the program ran. */
  readonly project?: ProjectRef;
}

/** The sessions of an agent, as the table and its reader list them. */
export function sessionsIn({ agent, env, project }: Place, key: Buffer = Buffer.alloc(32)) {
  const row = AGENT_TABLE.find(one => one.key === agent) as AgentRow;
  const reader = AGENT_READERS.find(one => one.agent === agent) as AgentReader;
  let places = unwrap(sessionPlaces(row, env)) ?? [];
  if (reader.projectPlaces !== undefined) {
    if (project === undefined) throw new Error(`${agent} needs the project in which it ran`);
    places = unwrap(reader.projectPlaces(places, { p: project, folders: [] })).places;
  }
  return { reader, places, database: places[0] ?? '', sessions: unwrap(reader.list(places, LIST_LIMITS, key)).sessions };
}

/** What the store holds of one session after an ingest, and what the reader says of its origin. */
export interface Read {
  readonly nativeId: string;
  readonly copyOf: string | null;
  readonly unnamedParent: boolean;
  readonly events: readonly ArchiveEvent[];
  readonly unknown: readonly unknown[];
  /** The mark and the text of each stored prompt. */
  readonly marks: readonly (readonly [mark: string, text: string])[];
}

const roots: string[] = [];

/** A project of its own. With `git` it is a repository with one commit, as a program of a project wants it. */
export function newProject(git = false): ProjectRef {
  const project = unwrap(checkActiveProject(initializedRoot(git)));
  if (git) runGit(project.root, ['commit', '--allow-empty', '-m', 'first']);
  unwrap(repairAtStart(project));
  roots.push(project.root);
  return project;
}

/** A test file calls this after its last test. */
export function removeProjects(): void {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}

function storedOf(project: ProjectRef, id: SessionId): Pick<Read, 'events' | 'unknown' | 'marks'> {
  const header = findHeader(project, id);
  // A copy with no row of its own gets no session.
  if (!header.ok && header.error.code === 'NOT_FOUND') return { events: [], unknown: [], marks: [] };
  const side = unwrap(readSideFile(project, unwrap(pathsForHeader(unwrap(header)))));
  if (side.state !== 'known') throw new Error(`side file is ${side.state}`);
  const events = storedEvents(project, id);
  const marks = side.side.prompts.map(([seq, , mark]) =>
    [mark, events.find(event => event.seq === seq)?.text ?? ''] as const);
  return { events, unknown: side.side.unknown, marks };
}

/** Each session of an agent, the oldest first, taken into the store of a project. */
export async function ingestAll(project: ProjectRef, place: Place): Promise<readonly Read[]> {
  const key = Buffer.from(unwrap(readState(project)).hmac_key, 'hex');
  const { reader, sessions } = sessionsIn(place, key);
  const headed = sessions.map(session => ({ session, head: unwrap(reader.head(session, key)) }))
    .toSorted((a, b) => a.head.startedAt.localeCompare(b.head.startedAt));
  const reads: Read[] = [];
  for (const { session, head } of headed) {
    const source = unwrap(reader.source(session, key));
    const made = unwrap(await ingestSession(project, source, { runner: linearRunner }));
    reads.push({
      nativeId: head.nativeId, copyOf: source.session.copyOf?.nativeId ?? null, unnamedParent: head.unnamedParent === true,
      ...storedOf(project, made.sessionId),
    });
  }
  return reads;
}

/** A read into a new project, and a search in all files of that store. */
export async function readFresh(place: Place) {
  const project = newProject();
  const reads = await ingestAll(project, place);
  return { reads, holds: (needle: string) => someFileHolds(project.root, needle) };
}

/** Run a read at its moment between two runs. Each test that asks for it gets its result, or its error. */
export async function kept<T>(read: () => Promise<T>): Promise<() => T> {
  try {
    const value = await read();
    return () => value;
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

/** How many events of these sessions hold a text. `opencode run` of 1.x puts quotes around its message. */
export const times = (reads: readonly Read[], text: string): number =>
  reads.flatMap(read => read.events).filter(event => event.text.includes(text)).length;

export const holding = (reads: readonly Read[], text: string): Read => {
  const found = reads.find(read => times([read], text) > 0);
  if (found === undefined) throw new Error(`no session with ${text}`);
  return found;
};

/** The marks of each session that has a prompt, each with the one of `prompts` that it holds. */
export const marksOf = (reads: readonly Read[], prompts: readonly string[]): readonly (readonly string[])[] => reads
  .map(read => read.marks.map(([mark, text]) => `${mark} ${prompts.find(prompt => text.includes(prompt)) ?? text}`))
  .filter(marks => marks.length > 0);

/** The files that hold the rows of a database. */
export const filesOfDatabase = (database: string): readonly string[] => [database, `${database}-wal`];
const bytesOf = (file: string): Buffer => (existsSync(file) ? readFileSync(file) : Buffer.alloc(0));
/** What the program wrote into its database, as one text. */
export const written = (database: string): string =>
  filesOfDatabase(database).map(file => bytesOf(file).toString('latin1')).join('');

const filesAt = (path: string): readonly string[] => {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return [];
  if (stat.isFile()) return [path];
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter(item => item.isFile())
    .map(item => join(item.parentPath, item.name));
};

/**
 * The size and the bytes of each file at these paths, a folder with all files below it. The `-shm` file of a database is
 * the index of its journal, which each reader of it writes, and an empty journal holds no row: both are left out.
 */
export const digestsOf = (paths: readonly string[]): readonly (readonly [file: string, size: number, hash: string])[] =>
  paths.flatMap(filesAt)
    .filter(file => !file.endsWith('-shm') && !(file.endsWith('-wal') && statSync(file).size === 0))
    .toSorted()
    .map(file => {
      const bytes = readFileSync(file);
      return [file, bytes.length, createHash('sha256').update(bytes).digest('hex')] as const;
    });

/** A read changes no file of the program, while no program of `folder` is at work. */
export async function expectUnchanged(
  place: Place, paths: readonly string[], scratch: Scratch, folder: string,
): Promise<void> {
  expect(scratch.leftPrograms(folder)).toEqual([]);
  const before = digestsOf(paths);
  expect(before.length).toBeGreaterThan(0);
  const { reads } = await readFresh(place);
  expect(reads.length).toBeGreaterThan(0);
  expect(digestsOf(paths)).toEqual(before);
}

/**
 * The journal mode of a database, the columns that the reader asked and that are not there, and the tables of
 * `bySession` with no index on the session id. `asked` holds the columns that the reader asked of each table.
 */
export function databaseFacts(
  database: string, asked: ReadonlyMap<string, readonly string[]>, tables: readonly string[],
  bySession: readonly string[],
) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const names = (sql: string, of: string): string[] => db.prepare(sql).all(of).map(row => String(row['name']));
    const indexed = (table: string): boolean => names('SELECT name FROM pragma_index_list(?)', table)
      .some(index => names('SELECT name FROM pragma_index_info(?) WHERE seqno = 0', index)[0] === 'session_id');
    return {
      journal: db.prepare('PRAGMA journal_mode').get()?.['journal_mode'],
      missing: tables.flatMap(table => {
        const there = new Set(names('SELECT name FROM pragma_table_xinfo(?)', table));
        return (asked.get(table) ?? ['no table of the reader']).filter(column => !there.has(column))
          .map(column => `${table}.${column}`);
      }),
      unindexed: tables.filter(table => bySession.includes(table) && !indexed(table)),
    };
  } finally {
    db.close();
  }
}

/** The events of the second read hold those of the first one as they were, and then only the new message. */
export function expectOnlyNew(first: Read, second: Read, added: readonly string[], old: readonly string[]): void {
  expect(first.events.length).toBeGreaterThan(0);
  expect(second.events.slice(0, first.events.length)).toEqual(first.events);
  const text = second.events.slice(first.events.length).map(event => event.text).join('\n');
  expect([...added, ...old].map(part => text.includes(part))).toEqual([...added.map(() => true), ...old.map(() => false)]);
}

/** A failed call of the file `absent` is stored with its result, as a call that worked is. */
export function expectFailedCall(reads: readonly Read[], absent: string): void {
  const events = reads.flatMap(read => read.events);
  const call = events.find(event => event.kind === 'tool_use' && event.text.includes(absent));
  expect(call).toBeDefined();
  expect(events.filter(event => event.kind === 'tool_result' && event.tool_use_id === call?.tool_use_id)).toHaveLength(1);
}

/** The end of a suite: no program of `folder` runs on. */
export async function closeRun(
  scratch: Scratch | undefined, model: FakeModel | undefined, folder: string | undefined,
): Promise<void> {
  scratch?.close();
  await model?.close();
  await new Promise(done => setTimeout(done, 300));
  expect(folder === undefined ? [] : scratch?.leftPrograms(folder) ?? []).toEqual([]);
}
