import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err, parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COPIES, EVENTS, INDEXES, KV, MESSAGES, MESSAGES_2, PARTS, PARTS_2, SCHEMA, SESSIONS, SESSIONS_2, TABLES_2,
  bumpSession as bump, changeDatabase, insertRow as insert,
} from '../../../tests/helpers/agent-databases.js';
import type { Value } from '../../../tests/helpers/agent-databases.js';
import { DEEP, DEEP_TEXT, withDeep } from '../../../tests/helpers/deep-value.js';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { eventsFileText } from '../../../tests/helpers/session-capture.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { coverAllAgents, coverNewAgents } from '../src/agents/decision.js';
import type { FormRow } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader, ListedSession } from '../src/agents/readers.js';
import { scanAgents } from '../src/agents/scan.js';
import type { ScanOptions, ScanReport } from '../src/agents/scan.js';
import { AGENT_TABLE, sessionPlaces } from '../src/agents/table.js';
import type { AgentRow } from '../src/agents/table.js';
import { checkActiveProject } from '../src/project.js';
import { search } from '../src/recall/engine.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

const OPENCODE = unwrap(parseAgentKey('opencode'));
const TABLE = fixedTable('opencode');
const SINCE = '2026-12-29T08:00:00.000Z';
/** The start of each session, in milliseconds. */
const START = Date.parse('2026-12-29T09:00:00.000Z');
const SESSION = 'ses_1';
/** Invented values. No redaction rule masks their line, so only the rules for listed files and late output keep one out. */
const VALUE = '4821-0093';
const CONTROL = '7350-6612';
const line = (value: string): string => `the gate opens at ${value}`;

let root: string;
let file: string;
let folder = '';
let made = 0;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(homedir(), 'opencode-root-')));
  mkdirSync(join(root, 'opencode'), { recursive: true });
  file = join(root, 'opencode', 'opencode.db');
  made = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const change = (write: (db: DatabaseSync) => void): void => changeDatabase(file, write);

const create = (schema = SCHEMA): void => change(db => db.exec(`PRAGMA journal_mode = wal; ${schema}`));

function addSession(id = SESSION, over: Record<string, Value> = {}): void {
  change(db => insert(db, 'session', {
    id, directory: folder === '' ? '/invented/project' : folder, version: '1.19.6', time_created: START,
    time_updated: START, ...over,
  }));
}

interface Sent {
  readonly id?: string;
  readonly session?: string;
  /** Seconds after the start of the session. */
  readonly at?: number;
  /** Fields of the data of the message, which win. */
  readonly data?: Record<string, unknown>;
}

const next = (prefix: string): string => `${prefix}_${String(made += 1).padStart(4, '0')}`;

function addPart(db: DatabaseSync, message: string, part: unknown, session = SESSION, id = next('prt')): string {
  insert(db, 'part', {
    id, message_id: message, session_id: session, time_created: START, time_updated: START,
    data: typeof part === 'string' ? part : JSON.stringify(part),
  });
  bump(db, session);
  return id;
}

/** One message with its parts. An assistant message is complete, unless `data` says other. */
function message(role: 'user' | 'assistant', parts: readonly unknown[], { id, session = SESSION, at, data }: Sent = {}): string {
  const given = id ?? next('msg');
  const created = START + (at ?? made) * 1000;
  change(db => {
    insert(db, 'message', {
      id: given, session_id: session, time_created: created, time_updated: created,
      data: JSON.stringify({
        role, time: { created, ...(role === 'assistant' ? { completed: created + 1 } : {}) }, ...data,
      }),
    });
    bump(db, session);
    for (const part of parts) addPart(db, given, part, session);
  });
  return given;
}

const open = (at: number): Record<string, unknown> => ({ time: { created: START + at * 1000 } });
const text = (said: string, more: object = {}): object => ({ type: 'text', text: said, ...more });
const synthetic = (said: string): object => text(said, { synthetic: true });
const attached = (more: object = {}): object => ({ type: 'file', mime: 'text/plain', filename: 'a.ts', url: 'file:///x/a.ts', ...more });
const done = (input: object, output: string, more: object = {}): object => ({ status: 'completed', input, output, ...more });
const tool = (callID: string, name: string, state: object): object => ({ type: 'tool', callID, tool: name, state });
const ran = (callID: string, name: string, input: object, output: string): object => tool(callID, name, done(input, output));
const rule = (permission: string): object => ({ permission, action: 'deny', pattern: '*' });
/** The rules that `opencode run` writes on a new session. */
const RUN_RULES = ['question', 'plan_enter', 'plan_exit'].map(rule);

/** A prompt, and the answer to it. */
function talk(prompt: string, answer: string, sentBy: Sent = {}): void {
  message('user', [text(prompt)], sentBy);
  message('assistant', [text(answer)], sentBy);
}

/** An id in the form of OpenCode: its first characters hold the time, here in seconds after the start of the session. */
const msgId = (at: number, tail = 'AbCdEfGhIjKlMn'): string => `msg_${(START + at * 1000).toString(16).padStart(12, '0')}${tail}`;

function addSession2(id = SESSION, over: Record<string, Value> = {}): void {
  change(db => insert(db, 'session_v2', {
    id, directory: folder === '' ? '/invented/project' : folder, version: '2.7.0', time_created: START,
    time_updated: START, ...over,
  }));
}

/** One row of `session_message`. An answer is complete, unless `data` says other. */
function row2(type: string, data: object | string, { id, session = SESSION, at }: Sent = {}): string {
  const seq = made += 1;
  const given = id ?? `msg_${String(seq).padStart(4, '0')}`;
  const created = START + (at ?? seq) * 1000;
  const times = { created, ...(type === 'assistant' ? { completed: created + 1 } : {}) };
  change(db => {
    insert(db, 'session_message', {
      id: given, session_id: session, type, seq, time_created: created,
      data: typeof data === 'string' ? data : JSON.stringify({ time: times, ...data }),
    });
    bump(db, session);
  });
  return given;
}

function addPart2(message: string, ordinal: number, item: object | string, session = SESSION): void {
  change(db => {
    insert(db, 'session_part', {
      message_id: message, session_id: session, ordinal, data: typeof item === 'string' ? item : JSON.stringify(item),
    });
    bump(db, session);
  });
}

const user2 = (words: string, more: object = {}, sent: Sent = {}): string => row2('user', { text: words, ...more }, sent);
const answer2 = (content: readonly unknown[], sent: Sent = {}): string => row2('assistant', { content }, sent);
const text2 = (words: string): object => ({ type: 'text', text: words });
const tool2 = (id: string, name: string, state: object, time: object = { created: START, completed: START }): object =>
  ({ type: 'tool', id, name, state, time });
const done2 = (input: object, output: string): object => ({ status: 'completed', input, content: [{ type: 'text', text: output }] });
const ran2 = (id: string, name: string, input: object, output: string): object => tool2(id, name, done2(input, output));
/** A synthetic row of a kind that gives a note. */
const note2 = (words: string, sent: Sent = {}): string => row2('synthetic', { text: words, metadata: { source: 'goal' } }, sent);
/** A move of the session from one folder to another. */
const moved2 = (from: string, to: string): string =>
  row2('location-switched', { location: { directory: to }, previous: { location: { directory: from } } });

/** The folder of each call, where it is not the folder of the session now. */
const foldersOf = (rows: readonly FormRow[]): Array<string | undefined> =>
  rows.flatMap(row => (row.type === 'tool_call' ? [row.folder] : []));
/** The texts of the rows that an `undone` row covers. */
const undoneOf = (rows: readonly FormRow[]): string[] => rows.flatMap(row =>
  (row.type === 'undone' && 'row' in row.from ? saidBy(rows.slice(row.from.row)) : []));

const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === OPENCODE) as AgentReader;
const listing = (): readonly ListedSession[] => unwrap(reader().list([file], LIST_LIMITS)).sessions;
const ids = (): string[] => listing().map(one => one.id);
const listed = (id = SESSION): ListedSession => listing().find(one => one.id === id) as ListedSession;
const head = (id = SESSION) => unwrap(reader().head(listed(id), Buffer.alloc(32)));
const sourceOf = (id = SESSION) => unwrap(reader().source(listed(id), Buffer.alloc(32)));
const fault = (code: string): object => ({ ok: false, error: expect.objectContaining({ code }) });

/** All rows of one read. */
function read(id = SESSION) {
  const opened = unwrap(sourceOf(id).open(undefined));
  const rows: FormRow[] = [];
  let oversize = 0;
  for (let chunks = 0; chunks < 1_000; chunks += 1) {
    const chunk = unwrap(opened.next());
    rows.push(...chunk.rows);
    oversize += chunk.oversize;
    if (chunk.done) return { rows, oversize, whole: chunk.whole === true, fromStart: opened.fromStart, chunks: chunks + 1 };
  }
  throw new Error('no end');
}

/** The type, the row id, the part and the text of each row, as far as a row has them. */
const told = (rows: readonly FormRow[]): string[] => rows.map(row => [
  row.type, row.type === 'unknown' || row.type === 'undone' ? '' : row.nativeId ?? '-', row.part,
  'text' in row ? row.text : row.type === 'dropped' ? row.what : row.type === 'unknown' ? row.name
    : row.type === 'tool_call' ? row.tool : '',
].join('|'));
/** `told` without the ids of the rows. */
const said = (rows: readonly FormRow[]): string[] => told(rows).map(row => row.replace(/\|prt_\d+\|/u, '|'));
const marks = (rows: readonly FormRow[]): string[] => rows.flatMap(row => (row.type === 'prompt' ? [row.mark] : []));
const saidBy = (rows: readonly FormRow[]): string[] => rows.flatMap(row => ('text' in row ? [row.text] : []));

describe('the place of the OpenCode database', () => {
  const row = AGENT_TABLE.find(one => one.key === 'opencode') as AgentRow;
  const places = (env: NodeJS.ProcessEnv) => sessionPlaces(row, { HOME: '/home/u', ...env });

  it.each<readonly [string, NodeJS.ProcessEnv, string]>([
    ['the default', {}, '/home/u/.local/share/opencode/opencode.db'],
    ['below XDG_DATA_HOME', { XDG_DATA_HOME: '/data/x' }, '/data/x/opencode/opencode.db'],
    ['the file of OPENCODE_DB, which wins', { OPENCODE_DB: '/data/my.db', XDG_DATA_HOME: '/data/x' }, '/data/my.db'],
    ['the default for empty variables', { OPENCODE_DB: '', XDG_DATA_HOME: '' }, '/home/u/.local/share/opencode/opencode.db'],
  ])('is %s', (_name, env, path) => {
    expect(unwrap(places(env))).toEqual([path]);
  });

  it.each(['opencode.db', ':memory:'])('refuses OPENCODE_DB=%s, which is not absolute', value => {
    expect(places({ OPENCODE_DB: value })).toEqual(fault('BAD_INPUT'));
  });

  it('is watched with its log', () => {
    expect(reader().watched?.([file], [])).toEqual([file, `${file}-wal`]);
  });

  it('is not turned on', () => {
    expect(row.active).toBe(false);
  });
});

describe('the shape of the OpenCode database', () => {
  it.each<readonly [string, string]>([
    ['a database with no tables of OpenCode', 'CREATE TABLE other (id);'],
    ['sessions with no change numbers', `${SESSIONS}${MESSAGES}${PARTS}`],
    ['sessions with no parts', `${SESSIONS}${MESSAGES}${EVENTS}`],
    ['change numbers alone', EVENTS],
    ['sessions with no permission column', `${SESSIONS.replace('permission TEXT, ', '')}${MESSAGES}${PARTS}${EVENTS}`],
    ['messages with no data column', `${SESSIONS}${MESSAGES.replace(', data TEXT', '')}${PARTS}${EVENTS}`],
  ])('refuses %s', (_name, schema) => {
    create(schema);

    expect(reader().list([file], LIST_LIMITS)).toEqual(fault('BAD_INPUT'));
  });

  it.each<readonly [string, string]>([
    ['only the new session table', COPIES],
    ['the new session table and some other new tables', `${COPIES}${KV}CREATE TABLE session_message (id TEXT);`],
  ])('has no 1.x session with %s', (_name, schema) => {
    create(schema);

    expect(unwrap(reader().list([file], LIST_LIMITS))).toEqual({ sessions: [], limited: false });
  });

  it('reads the 1.x sessions of a file that holds only some of the new tables', () => {
    create(`${SCHEMA}${COPIES}CREATE TABLE session_message (id TEXT);`);
    addSession();

    expect(ids()).toEqual([SESSION]);
  });

  it('is empty with no database', () => {
    expect(unwrap(reader().list([file], LIST_LIMITS))).toEqual({ sessions: [], limited: false });
  });

  it('waits for a database that was written just now', () => {
    create();
    addSession();
    utimesSync(file, new Date(), new Date());

    expect(reader().list([file], LIST_LIMITS)).toEqual(fault('LOCK_BUSY'));
  });
});

describe('the list of the OpenCode sessions', () => {
  beforeEach(() => create(`${SCHEMA}${COPIES}${KV}`));

  it('gives each session as one file of the database, by its id', () => {
    addSession();
    message('user', [text('Invented.')]);

    expect(listing()).toEqual([{
      id: SESSION, files: [expect.objectContaining({ path: file, name: 'main', mtimeMs: START, signal: expect.any(String) })],
      folder: '/invented/project',
    }]);
  });

  it('gives the present folder of each session, and none for one that is no text', () => {
    addSession(SESSION, { directory: '/invented/one' });
    addSession('ses_2', { directory: null });

    expect(listing().map(one => [one.id, one.folder]).toSorted())
      .toEqual([[SESSION, '/invented/one'], ['ses_2', undefined]]);
  });

  it('measures a session by the number of its saved changes', () => {
    addSession();
    addSession('ses_2');
    message('user', [text('one'), text('two'), text('three')]);

    expect((listed().files[0]?.size ?? 0) > (listed('ses_2').files[0]?.size ?? 0)).toBe(true);
  });

  it.each<readonly [string, string]>([
    ['a saved change', `UPDATE event_sequence SET seq = seq + 1 WHERE aggregate_id = '${SESSION}'`],
    ['a lower number, as a copy sets it', `UPDATE event_sequence SET seq = 0 WHERE aggregate_id = '${SESSION}'`],
    ['a lost number, as an import leaves it', `DELETE FROM event_sequence WHERE aggregate_id = '${SESSION}'`],
    ['a new time of the session', `UPDATE session SET time_updated = 1 WHERE id = '${SESSION}'`],
  ])('changes the signal of a session for %s, and of no other', (_name, sql) => {
    addSession();
    addSession('ses_2');
    talk('Invented prompt.', 'Invented answer.');
    talk('Other prompt.', 'Other answer.', { session: 'ses_2' });
    const before = [listed().files[0]?.signal, listed('ses_2').files[0]?.signal];

    change(db => db.exec(sql));

    expect([listed().files[0]?.signal === before[0], listed('ses_2').files[0]?.signal]).toEqual([false, before[1]]);
  });

  it.each<readonly [string, string]>([
    ['a new message', `INSERT INTO message VALUES ('msg_new', '${SESSION}', ${START}, ${START}, '{}')`],
    ['a new part', `INSERT INTO part VALUES ('prt_new', 'msg_new', '${SESSION}', ${START}, ${START}, '{}')`],
  ])('changes the signal of a session with no number for %s, and of no other', (_name, sql) => {
    addSession();
    addSession('ses_2');
    talk('Invented prompt.', 'Invented answer.');
    talk('Other prompt.', 'Other answer.', { session: 'ses_2' });
    change(db => db.exec('DELETE FROM event_sequence'));
    const before = [listed().files[0]?.signal, listed('ses_2').files[0]?.signal];

    change(db => db.exec(sql));

    expect([listed().files[0]?.signal === before[0], listed('ses_2').files[0]?.signal]).toEqual([false, before[1]]);
  });

  it('gives no more sessions than the limit, the newest ids first', () => {
    for (const id of ['ses_c', 'ses_a', 'ses_b']) addSession(id);

    const found = unwrap(reader().list([file], { ...LIST_LIMITS, files: 2 }));

    expect([found.sessions.map(one => one.id), found.limited]).toEqual([['ses_a', 'ses_b'], true]);
  });

  it('lists more sessions than one page holds', () => {
    change(db => {
      db.exec('BEGIN');
      for (let at = 0; at < 1_201; at += 1) {
        insert(db, 'session', { id: `ses_${String(at).padStart(5, '0')}`, directory: '/x', time_created: START, time_updated: START });
      }
      db.exec('COMMIT');
    });

    expect([ids().length, new Set(ids()).size]).toEqual([1_201, 1_201]);
  });

  it('asks no message and no part, and looks up the other tables by their keys', () => {
    addSession();
    talk('Invented prompt.', 'Invented answer.');
    const queries = new Set<string>();
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function record(this: DatabaseSync, sql: string) {
      if (/\bFROM session\b/u.test(sql)) queries.add(sql);
      return prepare.call(this, sql);
    });
    listing();
    vi.restoreAllMocks();

    const db = new DatabaseSync(file);
    const plans = [...queries].flatMap(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)));
    db.close();

    expect(queries.size).toBe(1);
    expect([...queries].filter(sql => /\b(?:message|part)\b/u.test(sql))).toEqual([]);
    expect(plans.filter(plan => /TEMP B-TREE|AUTOMATIC|^SCAN (?:e|k|v)\b/u.test(plan))).toEqual([]);
  });
});

describe('a session that the copy to the new tables left behind', () => {
  /** The end of the copy, in seconds after the start of the session. */
  const END = 600;
  const phase = (value: string, time: Value = START + END * 1000): void => change(db => insert(db, 'kv', {
    key: 'migration.v1-v2', value, time_updated: time,
  }));
  const complete = '{"phase":"completed"}';

  beforeEach(() => {
    create(`${SCHEMA}${COPIES}${KV}`);
    addSession('ses_copied');
    addSession('ses_deleted');
    addSession('ses_later', { time_created: START + (END + 1) * 1000 });
    change(db => insert(db, 'session_v2', { id: 'ses_copied' }));
  });

  it.each<readonly [string, () => void, readonly string[]]>([
    ['no copy', () => undefined, ['ses_copied', 'ses_deleted', 'ses_later']],
    ['a copy that runs', () => phase('{"phase":"sessions","cursor":"ses_x"}'), ['ses_copied', 'ses_deleted', 'ses_later']],
    ['a complete copy', () => phase(complete), ['ses_copied', 'ses_later']],
    ['a complete copy with no time', () => phase(complete, 'soon'), ['ses_copied']],
    ['a copy state that can not be read', () => phase('{'), ['ses_copied', 'ses_later']],
  ])('is listed as it must be with %s', (_name, act, expected) => {
    act();

    expect(ids()).toEqual(expected);
  });

  it('is left out from the time of the end of the copy too', () => {
    phase(complete, START);

    expect(ids()).toEqual(['ses_copied', 'ses_later']);
  });

  it('gives no start and no source once it is deleted', () => {
    const before = listed('ses_deleted');
    const source = unwrap(reader().source(before, Buffer.alloc(32)));
    phase(complete);

    expect([reader().head(before, Buffer.alloc(32)), reader().source(before, Buffer.alloc(32)), source.open(undefined)])
      .toEqual([fault('NOT_FOUND'), fault('NOT_FOUND'), fault('NOT_FOUND')]);
  });

  it('reads the old rows of a session that is in both', () => {
    phase(complete);
    message('user', [text('Invented.')], { session: 'ses_copied' });

    expect(saidBy(read('ses_copied').rows)).toEqual(['Invented.']);
  });
});

describe('the start of an OpenCode session', () => {
  beforeEach(() => create());

  it('gives its folder, its start time, its version and no parent', () => {
    addSession();

    const { session } = sourceOf();

    expect([head(), session.productVersion, session.copyOf, session.parent, session.folder]).toEqual([
      { nativeId: SESSION, folder: '/invented/project', startedAt: '2026-12-29T09:00:00.000Z', parents: [] },
      '1.19.6', null, null, '/invented/project',
    ]);
  });

  it('gives the parent of a subagent', () => {
    addSession('ses_0');
    addSession(SESSION, { parent_id: 'ses_0' });

    expect([head().parents, head().unnamedParent, sourceOf().session.parent]).toEqual([['ses_0'], undefined, 'ses_0']);
  });

  it('has an unnamed parent for a parent id that can not be read', () => {
    addSession(SESSION, { parent_id: new Uint8Array([1]) });

    expect([head().parents, head().unnamedParent]).toEqual([[], true]);
  });

  it('has an unnamed parent for messages from before its start, and marks them as imported', () => {
    addSession();
    message('user', [text('Invented old prompt.')], { at: -60 });
    message('user', [text('A new prompt.')], { at: 1 });

    expect([head().unnamedParent, head().parents, read().rows.map(row => 'imported' in row && row.imported)])
      .toEqual([true, [], [true, false]]);
  });

  it('loads no content of a part for the start', () => {
    addSession();
    message('user', [text('Invented.')]);
    const queries: string[] = [];
    const prepare = DatabaseSync.prototype.prepare;
    const found = listed();
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function record(this: DatabaseSync, sql: string) {
      queries.push(sql);
      return prepare.call(this, sql);
    });

    unwrap(reader().head(found, Buffer.alloc(32)));

    expect(queries.filter(sql => /\b(?:FROM|JOIN) part\b/u.test(sql))).toEqual([]);
  });

  it.each<readonly [string, Record<string, Value>]>([
    ['no folder', { directory: null }],
    ['a start time that is no number', { time_created: 'today' }],
    ['a start time that is no date', { time_created: 9e15 }],
  ])('refuses a session with %s', (_name, over) => {
    addSession(SESSION, over);

    expect(reader().head(listed(), Buffer.alloc(32))).toEqual(fault('BAD_INPUT'));
  });

  it('gives NOT_FOUND for a session that is gone', () => {
    addSession();
    const before = listed();
    change(db => db.exec('DELETE FROM session'));

    expect(reader().head(before, Buffer.alloc(32))).toEqual(fault('NOT_FOUND'));
  });
});

describe.each<readonly [string, string]>([['no index', SCHEMA], ['an index on the session', `${SCHEMA}${INDEXES}`]])(
  'the rows of an OpenCode session, in a database with %s', (_name, schema) => {
    beforeEach(() => {
      create(schema);
      addSession();
    });

    it('gives each read from the start, in the order of the messages and then of the parts', () => {
      message('assistant', [text('second'), text('third')], { id: 'msg_a', at: 20 });
      message('user', [text('first')], { id: 'msg_z', at: 10 });
      message('assistant', [text('fourth')], { id: 'msg_b', at: 20 });
      addSession('ses_2');
      talk('Other prompt.', 'Other answer.', { session: 'ses_2' });
      change(db => addPart(db, 'msg_gone', text('A part with no message.')));

      const all = read();

      expect([all.fromStart, all.whole, told(all.rows)]).toEqual([true, true, [
        'prompt|prt_0003|0|first', 'answer|prt_0001|0|second', 'answer|prt_0002|0|third', 'answer|prt_0004|0|fourth',
      ]]);
    });

    it('reads more rows than one query gives, in chunks', () => {
      change(db => {
        db.exec('BEGIN');
        for (let at = 1; at <= 501; at += 1) {
          const id = `msg_${String(at).padStart(4, '0')}`;
          insert(db, 'message', {
            id, session_id: SESSION, time_created: START + at, time_updated: START,
            data: JSON.stringify({ role: 'assistant', time: { created: START + at, completed: START + at } }),
          });
          addPart(db, id, text(`row ${at}`), SESSION, `prt_${String(at).padStart(4, '0')}`);
        }
        db.exec('COMMIT');
      });

      const all = read();

      expect([all.rows.length, saidBy(all.rows).at(-1), all.chunks > 1, all.whole]).toEqual([501, 'row 501', true, true]);
    });
  });

describe('the rows of an OpenCode session', () => {
  beforeEach(() => {
    create();
    addSession();
  });

  it('gives an empty whole read for a session with no message', () => {
    expect(read()).toEqual(expect.objectContaining({ rows: [], whole: true }));
  });

  it('gives NOT_FOUND, not an empty read, for a session that was deleted', () => {
    const source = sourceOf();
    change(db => db.exec('DELETE FROM session'));

    expect(source.open(undefined)).toEqual(fault('NOT_FOUND'));
  });

  it('leaves out a row that is gone at its page, and does not say that the read is whole', () => {
    talk('Invented prompt.', 'Invented answer.');
    const opened = unwrap(sourceOf().open(undefined));
    change(db => db.exec("DELETE FROM part WHERE id = 'prt_0002'"));

    const chunk = unwrap(opened.next());

    expect([saidBy(chunk.rows), chunk.done, chunk.whole]).toEqual([['Invented answer.'], true, undefined]);
  });

  it('gives a call and its result by the id of the part, and each attachment its own part', () => {
    message('assistant', [tool('c1', 'read', done({ filePath: 'a.png' }, 'Image read successfully', {
      metadata: { preview: 'metadata copy' }, time: { start: 1, end: 2, compacted: 3 },
      attachments: [
        { type: 'file', mime: 'application/pdf', url: 'data:application/pdf;base64,JVBE' },
        { type: 'file', mime: 'image/png', url: 'data:image/png;base64,iVBO' },
      ],
    }))], { id: 'msg_a' });

    const { rows } = read();

    expect([told(rows), rows.flatMap(row => (row.type === 'tool_call' || row.type === 'tool_result' ? [row.callId] : []))])
      .toEqual([[
        'tool_call|prt_0001|0|read', 'tool_result|prt_0001|0|Image read successfully',
        'dropped|prt_0001|1|picture', 'dropped|prt_0001|2|encoded',
      ], ['c1', 'c1']]);
  });

  it('gives the text of a failed tool, and no metadata', () => {
    message('assistant', [tool('c1', 'bash', {
      status: 'error', error: 'Tool execution aborted', input: { command: 'ls' },
      metadata: { output: 'metadata copy', interrupted: true },
    })]);

    expect(said(read().rows)).toEqual(['tool_call|0|bash', 'tool_result|0|Tool execution aborted']);
  });

  it.each<readonly [string, object, Record<string, unknown>, boolean, readonly string[]]>([
    ['a text with its end', text('t', { time: { start: 1, end: 2 } }), open(1), false, ['answer|0|t']],
    ['a text of a complete message', text('t'), {}, false, ['answer|0|t']],
    ['a text with no end', text('t', { time: { start: 1 } }), open(1), false, []],
    ['a text with no end before a later message', text('t'), open(1), true, ['answer|0|t']],
    ['a reasoning with no end', { type: 'reasoning', text: 't', time: { start: 1 } }, open(1), false, []],
    ['a reasoning with its end', { type: 'reasoning', text: 't', time: { start: 1, end: 2 } }, open(1), false,
      ['dropped|0|reasoning']],
    ['a tool that runs', tool('c1', 'bash', { status: 'running', input: { command: 'ls' } }), open(1), false, []],
    ['a tool that waits', tool('c1', 'bash', { status: 'pending', input: {}, raw: '' }), open(1), false, []],
    ['a tool that never ended', tool('c1', 'bash', { status: 'running', input: { command: 'ls' } }), open(1), true,
      ['tool_call|0|bash']],
  ])('takes %s as it must', (_name, part, data, later, expected) => {
    message('assistant', [part], { at: 1, data });
    if (later) message('assistant', [], { at: 2 });

    const all = read();

    expect([said(all.rows), all.whole]).toEqual([expected, true]);
  });

  it('gives the parts of a prompt at once', () => {
    message('user', [text('Invented.')], { at: 1 });

    expect(said(read().rows)).toEqual(['prompt|0|Invented.']);
  });

  it.each<readonly [string, Record<string, Value>, readonly string[]]>([
    ['a session of a person', {}, ['first', 'later']],
    ['a session with other rules', { permission: JSON.stringify([rule('question')]) }, ['first', 'later']],
    ['a session with no rules in its list', { permission: '[]' }, ['first', 'later']],
    ['a session of the run command', { permission: JSON.stringify(RUN_RULES.toReversed()) }, ['no', 'no']],
    ['the rules of the run command with one more', { permission: JSON.stringify([...RUN_RULES, rule('task')]) }, ['first', 'later']],
    ['rules that are no JSON', { permission: '[' }, ['no', 'no']],
    ['rules that are no list', { permission: '{}' }, ['no', 'no']],
    ['rules that are no objects', { permission: '["question"]' }, ['no', 'no']],
    ['rules that are no text', { permission: new Uint8Array([1]) }, ['no', 'no']],
    ['a subagent', { parent_id: 'ses_0' }, ['no', 'no']],
  ])('marks the prompts of %s', (_name, over, expected) => {
    change(db => db.exec('DELETE FROM session'));
    addSession(SESSION, over);
    message('user', [text('Invented first.')]);
    message('user', [text('Invented second.')]);

    expect(marks(read().rows)).toEqual(expected);
  });

  it('gives a note or nothing for a text that no person wrote', () => {
    message('user', [
      text('Hidden from the model.', { ignored: true }), synthetic('Added by the program.'),
      synthetic('<task id="ses_2" state="completed">\n<task_result>\nInvented.\n</task_result>\n</task>'),
      synthetic('The following tool was executed by the user'),
      synthetic('The following tool was executed by the user, with more words.'),
      text('Continue if you have next steps.', { synthetic: true, metadata: { compaction_continue: true } }),
      text('A text of another kind.', { synthetic: true, metadata: { compaction_continue: 'yes', kind: 'other' } }),
    ]);
    message('user', [text('Look at @a.ts'), synthetic('Called the Read tool'), synthetic('const a = 1;'), attached()]);
    message('user', [
      synthetic('Reading MCP resource: notes (notes://a)'), synthetic('The text of the resource.'), text('Read it.'),
    ]);

    expect(said(read().rows)).toEqual([
      'note|0|Hidden from the model.', 'note|0|The following tool was executed by the user',
      'note|0|Continue if you have next steps.', 'prompt|0|Look at @a.ts', 'dropped|0|encoded', 'prompt|0|Read it.',
    ]);
  });

  it.each([
    '[/invented/app/.env]', '[/invented/app/.env:3]', '[/invented/app/.env:3-9]', '[/invented/app/.env:3:9]',
    '[file:///invented/app/.env:3]', '[/invented/app/[id]/.env]', '[C:\\invented\\.env:3]', '[sub/.env]',
  ])('cuts a listed file that an editor embeds in a prompt under %s, to the end of the text', header => {
    message('user', [text(`Explain it.\n${header}\n${line(VALUE)}\nmore lines`)]);
    message('user', [text(`${header}\r\n${line(VALUE)}`, { ignored: true })]);

    expect(saidBy(read().rows)).toEqual([`Explain it.\n${header}${LISTED_FILE_DROP}`, `${header}${LISTED_FILE_DROP}`]);
  });

  it.each([
    'Explain it.\n[/invented/app/notes.md:3]\ninvented content',
    'Settings:\n[core]\n[credentials]\n[section.env]\nkey = value',
    'See [docs/.env] for the form of the file.',
  ])('keeps a prompt with no header of a listed file word for word: %j', said => {
    message('user', [text(said)]);

    expect(saidBy(read().rows)).toEqual([said]);
  });

  it.each([
    ['slashes', `[${'/'.repeat(1_000_000)}]`], ['line numbers', `[/${':1'.repeat(500_000)}`],
  ])('reads a prompt with a long line of %s in a short time', (_name, said) => {
    message('user', [text(said)]);

    const start = performance.now();
    read();

    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('gives an answer, or a summary for a message of a compaction', () => {
    message('assistant', [text('Invented answer.')]);
    message('assistant', [text('A summary of the talk.')], { data: { summary: true } });
    message('user', [text('A prompt.')], { data: { summary: { diffs: [] } } });

    expect(said(read().rows)).toEqual(['answer|0|Invented answer.', 'summary|0|A summary of the talk.', 'prompt|0|A prompt.']);
  });

  const compaction = (overflow: boolean): void => {
    message('user', [{ type: 'compaction', auto: true, overflow }]);
    message('assistant', [text('A summary.')], { data: { summary: true } });
  };
  const picture = { type: 'file', mime: 'image/png', filename: 'a.png', url: 'data:image/png;base64,iVBO' };

  it.each<readonly [string, readonly object[]]>([
    ['the same parts', [text('Invented prompt.')]],
    ['a picture as its name', [text('Look.'), picture]],
  ])('gives nothing for the copy of the last prompt after an overflow, with %s', (_name, parts) => {
    message('user', [text('An earlier prompt.')]);
    message('user', parts);
    compaction(true);
    message('user', parts.map(part => (part === picture ? text('[Attached image/png: a.png]') : part)));
    message('user', [text('A later prompt.')]);

    expect(saidBy(read().rows).filter(one => one !== 'An earlier prompt.'))
      .toEqual([(parts[0] as { text: string }).text, 'A summary.', 'A later prompt.']);
  });

  it.each<readonly [string, boolean, string]>([
    ['a compaction with no overflow', false, 'Invented prompt.'],
    ['another text after an overflow', true, 'Another prompt.'],
  ])('gives the prompt after %s', (_name, overflow, after) => {
    message('user', [text('Invented prompt.')]);
    compaction(overflow);
    message('user', [text(after)]);

    expect(saidBy(read().rows)).toEqual(['Invented prompt.', 'A summary.', after]);
  });

  it('marks pictures, files and reasoning, gives nothing for book-keeping, and names an unknown part', () => {
    message('assistant', [
      { type: 'reasoning', text: 'I look first.', time: { start: 1, end: 2 } }, picture, attached({ mime: 'application/pdf' }),
      { type: 'step-start' }, { type: 'step-finish', reason: 'stop' }, { type: 'snapshot', snapshot: 'x' },
      { type: 'patch', hash: 'x', files: [] }, { type: 'agent', name: 'explore' }, { type: 'retry', attempt: 1 },
      { type: 'compaction', auto: true }, { type: 'subtask', prompt: 'Look at the parser.', agent: 'general' },
      { type: 'hologram', data: 'x' },
    ]);

    const all = read();

    expect([said(all.rows), all.whole]).toEqual([[
      'dropped|0|reasoning', 'dropped|0|picture', 'dropped|0|encoded', 'note|0|Look at the parser.',
      'unknown||0|opencode.hologram',
    ], true]);
  });

  it.each<readonly [string, unknown, number]>([
    ['a part that is no JSON', '{', 0],
    ['a part that is no object', '[1]', 0],
    ['a part over the limit', `{"type":"text","text":"${'x'.repeat(8 * 1024 * 1024)}"}`, 1],
    ['a tool with no state', { type: 'tool', callID: 'c1', tool: 'bash' }, 0],
    ['a completed tool with no output', tool('c1', 'bash', { status: 'completed', input: { command: 'ls' } }), 0],
  ])('does not throw for %s, and does not say that the read is whole', (_name, part, oversize) => {
    message('user', [part, text('Invented.')]);

    const all = read();

    expect([all.oversize, all.whole, saidBy(all.rows).filter(one => one === 'Invented.')]).toEqual([oversize, false, ['Invented.']]);
  });

  it.each<readonly [string, string, number]>([
    ['no JSON', '{', 0], ['no role', '{}', 0], ['over the limit', `{"x":"${'x'.repeat(8 * 1024 * 1024)}"}`, 1],
  ])('does not say that the read is whole for a message that is %s', (_name, data, oversize) => {
    message('user', [text('Lost.')], { id: 'msg_a' });
    change(db => db.prepare('UPDATE message SET data = ? WHERE id = ?').run(data, 'msg_a'));
    message('user', [text('Invented.')]);

    const all = read();

    expect([all.oversize, all.whole, saidBy(all.rows)]).toEqual([oversize, false, ['Invented.']]);
  });

  it('leaves out the parts over the limit of one message, and does not say that the read is whole', () => {
    const large = text('x'.repeat(6 * 1024 * 1024));
    message('assistant', [text('Invented.'), large, large, large]);

    const all = read();

    expect([all.rows.length, all.oversize, all.whole]).toEqual([3, 1, false]);
  });

  it('runs the rule for secret files in the folder of a shell call', () => {
    message('assistant', [
      ran('c1', 'bash', { command: 'ls', workdir: 'deep' }, 'a'), ran('c2', 'bash', { command: 'ls', workdir: '/other' }, 'a'),
      ran('c3', 'bash', { command: 'ls' }, 'a'),
    ]);

    expect(read().rows.flatMap(row => (row.type === 'tool_call' ? [row.folder] : [])))
      .toEqual(['/invented/project/deep', '/other', undefined]);
  });

  it('cuts a search result from the first file of the secret list', () => {
    const found = `Found 3 matches\n/invented/project/a.ts:\n  Line 1: kept\n\n/invented/project/.env:\n  Line 1: ${VALUE}`;
    message('assistant', [ran('c1', 'grep', { pattern: 'e' }, found)]);

    const [result] = saidBy(read().rows);

    expect([result?.includes('Line 1: kept'), result?.includes(VALUE), result?.includes(LISTED_FILE_DROP)])
      .toEqual([true, false, true]);
  });

  const revert = (value: unknown): void => change(db => {
    db.prepare('UPDATE session SET revert = ?').run(value === null || typeof value === 'string' ? value : JSON.stringify(value));
    bump(db, SESSION);
  });
  /** The texts of the rows that an `undone` row covers. */
  const undoneBy = (rows: readonly FormRow[]): string[] => rows.flatMap(row =>
    (row.type === 'undone' && 'row' in row.from ? saidBy(rows.slice(row.from.row)) : []));

  it.each<readonly [string, unknown, readonly string[]]>([
    ['from a message', { messageID: 'msg_b' }, ['two', 'three', 'four']],
    ['from a part', { messageID: 'msg_b', partID: 'prt_b2', snapshot: 'x' }, ['three', 'four']],
    ['of the first message', { messageID: 'msg_a' }, ['one', 'two', 'three', 'four']],
    ['of a message that is not there', { messageID: 'msg_x' }, []],
    ['of a part that is not in its message', { messageID: 'msg_b', partID: 'prt_c1' }, []],
    ['that is no JSON', '{', []],
    ['with no message id', {}, []],
    ['with a part id that is no text', { messageID: 'msg_b', partID: 1 }, []],
    ['that was redone', null, []],
  ])('marks the rows of an undo %s', (_name, value, expected) => {
    change(db => {
      for (const [id, parts] of [['a', ['one']], ['b', ['two', 'three']], ['c', ['four']]] as const) {
        insert(db, 'message', {
          id: `msg_${id}`, session_id: SESSION, time_created: START, time_updated: START,
          data: JSON.stringify({ role: 'assistant', time: { created: START, completed: START } }),
        });
        parts.forEach((one, at) => addPart(db, `msg_${id}`, text(one), SESSION, `prt_${id}${at + 1}`));
      }
    });
    revert(value);

    const all = read();

    expect([saidBy(all.rows), undoneBy(all.rows), all.whole]).toEqual([['one', 'two', 'three', 'four'], expected, true]);
  });

  it('takes each text column behind its guard, and orders and filters each query by an index', () => {
    change(db => db.exec(`${COPIES}${KV}${INDEXES}`));
    change(db => insert(db, 'kv', { key: 'migration.v1-v2', value: '{"phase":"sessions"}', time_updated: START }));
    addSession('ses_0');
    change(db => db.exec(`UPDATE session SET parent_id = 'ses_0', permission = '[]', revert = '{}' WHERE id = '${SESSION}'`));
    message('user', [text('Invented.')], { at: -60 });
    message('assistant', [text('Invented answer.')]);
    const queries = new Set<string>();
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function record(this: DatabaseSync, sql: string) {
      if (/\b(?:session|message|part)\b/u.test(sql) && !sql.includes('pragma_')) queries.add(sql);
      return prepare.call(this, sql);
    });
    listing();
    head();
    read();
    vi.restoreAllMocks();

    const db = new DatabaseSync(file);
    const plans = [...queries].flatMap(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)));
    db.close();

    expect(queries.size).toBeGreaterThanOrEqual(7);
    expect(plans.filter(plan => /TEMP B-TREE|AUTOMATIC|^SCAN (?:e|k|v|m|p|message|part)\b/u.test(plan))).toEqual([]);
    // A text column stands in the column list only inside its guard.
    const columns = /\b(?:id|session_id|message_id|parent_id|directory|version|revert|permission|data|value|key)\b/u;
    for (const sql of queries) {
      const bare = sql.replaceAll(/CASE WHEN typeof\([\w.]+\) <> 'text'[^]*? AS \w+_fault, CASE WHEN[^]*? END AS \w+/gu, '')
        .replaceAll(/EXISTS \([^]*?\bv\.id = s\.id\)|\(SELECT e\.seq[^)]*\)|\b[\w.]*(?:parent_id|permission) IS NULL|octet_length\([^)]*\)/gu, '')
        .replace(/\b(?:FROM|WHERE|ORDER BY)\b[^]*$/u, '');
      expect([sql, columns.test(bare)]).toEqual([sql, false]);
    }
  });
});

describe('the tables of the 2.x line', () => {
  it.each<readonly [string, string]>([
    ['the columns of its sessions and no messages', `${SESSIONS_2}${EVENTS}`],
    ['messages with no seq column', `${SESSIONS_2}${MESSAGES_2.replace('seq INTEGER, ', '')}${EVENTS}`],
    ['parts with no ordinal column', `${SESSIONS_2}${MESSAGES_2}${PARTS_2.replace('ordinal INTEGER, ', '')}${EVENTS}`],
    ['a part of the columns of its sessions', `${SESSIONS_2.replace('metadata TEXT, ', '')}${MESSAGES_2}${EVENTS}`],
    ['its tables and no change numbers', TABLES_2],
  ])('are refused with %s', (_name, schema) => {
    create(schema);

    expect(reader().list([file], LIST_LIMITS)).toEqual(fault('BAD_INPUT'));
  });

  it('can hold the sessions of 2.x and no messages in a 1.x file, whose sessions are read', () => {
    create(`${SCHEMA}${SESSIONS_2}`);
    addSession();
    message('user', [text('Invented.')]);
    addSession2();

    expect([ids(), saidBy(read().rows)]).toEqual([[SESSION], ['Invented.']]);
  });

  it('can be there with no parts, which came later', () => {
    create(`${SESSIONS_2}${MESSAGES_2}${EVENTS}`);
    addSession2();
    answer2([text2('Invented answer.')], { id: 'msg_a' });

    expect(told(read().rows)).toEqual(['answer|msg_a|0|Invented answer.']);
  });
});

describe('the list of the sessions of both lines', () => {
  beforeEach(() => create(`${SCHEMA}${TABLES_2}${KV}`));

  it('leaves out each session below the memory job, also a grandchild, and keeps one below a parent that is not there', () => {
    addSession2('ses_job', { metadata: '{"homeMemoryMaintenance":true}' });
    addSession2('ses_child', { parent_id: 'ses_job' });
    addSession2('ses_grandchild', { parent_id: 'ses_child' });
    // A session of both lines.
    addSession('ses_both', { parent_id: 'ses_job' });
    addSession2('ses_both', { parent_id: 'ses_job' });
    addSession2('ses_orphan', { parent_id: 'ses_gone' });

    expect(ids()).toEqual(['ses_orphan']);
  });

  it('follows eight parents, and leaves out a session whose parents do not end', () => {
    addSession2('ses_0');
    for (let at = 1; at <= 9; at += 1) addSession2(`ses_${at}`, { parent_id: `ses_${at - 1}` });
    addSession2('ses_one', { parent_id: 'ses_two' });
    addSession2('ses_two', { parent_id: 'ses_one' });

    expect(ids().toSorted()).toEqual(Array.from({ length: 9 }, (_, at) => `ses_${at}`));
  });

  it('gives each id one time, over many pages of both tables', () => {
    const one = Array.from({ length: 900 }, (_, at) => `ses_${String(at * 2).padStart(4, '0')}`);
    const two = Array.from({ length: 900 }, (_, at) => `ses_${String(at * 3).padStart(4, '0')}`);
    change(db => {
      db.exec('BEGIN');
      for (const id of one) insert(db, 'session', { id, directory: '/invented/project', time_created: START, time_updated: START });
      for (const id of two) insert(db, 'session_v2', { id, directory: '/invented/project', time_created: START, time_updated: START });
      // With a number, the list asks no count of the messages and the parts.
      for (const id of one) bump(db, id);
      db.exec('COMMIT');
    });
    const queries: string[] = [];
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function record(this: DatabaseSync, sql: string) {
      queries.push(sql);
      return prepare.call(this, sql);
    });

    const found = ids();

    expect([found.length, new Set(found).size, ids().join() === found.join()])
      .toEqual([new Set([...one, ...two]).size, new Set([...one, ...two]).size, true]);
    expect(queries.filter(sql => /\b(?:message|part|session_message|session_part)\b/u.test(sql) && !sql.includes('pragma_')))
      .toEqual([]);
  });

  it('gives the folder of the 2.x row, also for a session that has a 1.x row too', () => {
    addSession('ses_1', { directory: '/invented/one' });
    addSession('ses_both', { directory: '/invented/old' });
    addSession2('ses_both', { directory: '/invented/new' });
    addSession2('ses_two', { directory: '/invented/two' });

    expect(listing().map(one => [one.id, one.folder]).toSorted())
      .toEqual([['ses_1', '/invented/one'], ['ses_both', '/invented/new'], ['ses_two', '/invented/two']]);
  });

  it('changes the signal of a session with the number and the time of each table that holds it', () => {
    addSession('ses_1');
    addSession('ses_both');
    addSession2('ses_both', { time_updated: START + 5 });
    addSession2('ses_two', { time_updated: START + 7 });
    change(db => bump(db, 'ses_two'));
    const signals = (): string[] => listing().map(one => `${one.id} ${one.files[0]?.signal}`).toSorted();

    expect(signals()).toEqual([
      `ses_1 [null,"${START}","0","0"]`,
      `ses_both [null,"${START}","${START + 5}","0","0"]`,
      `ses_two ["0",null,"${START + 7}"]`,
    ]);
  });

  it.each<readonly [string, Value]>([
    ['the memory job', JSON.stringify({ homeMemoryMaintenance: true })],
    ['a session with metadata that is no JSON', '{'],
    ['a session with metadata that is no object', '[1]'],
    ['a session with metadata that is no text', Buffer.from('{}')],
  ])('does not list %s', (_name, metadata) => {
    addSession();
    addSession2(SESSION, { metadata });
    addSession2('ses_two', { metadata });
    addSession2('ses_plain', { metadata: '{"other":1}' });

    expect(ids()).toEqual(['ses_plain']);
  });

  it('does not list a session that was deleted in 2.x, while its 1.x rows stay', () => {
    addSession();
    addSession('ses_kept');
    addSession2('ses_kept');
    change(db => insert(db, 'kv', { key: 'migration.v1-v2', value: '{"phase":"completed"}', time_updated: START + 1 }));

    expect(ids()).toEqual(['ses_kept']);
  });
});

describe('the rows of a 2.x session', () => {
  beforeEach(() => {
    create(`${TABLES_2}${EVENTS}`);
    addSession2();
  });

  it('gives the facts of the session with no 1.x tables', () => {
    user2('Invented.');

    expect([ids(), head().folder, head().parents, head().unnamedParent]).toEqual([[SESSION], '/invented/project', [], undefined]);
    expect(sourceOf().session).toMatchObject({ productVersion: '2.7.0', copyOf: null, parent: null });
  });

  it('gives each row with the id of its message and the place of its item', () => {
    user2('Look at it.', { files: [{ mime: 'text/plain' }, { mime: 'image/png' }], agents: [{ name: 'x' }] }, { id: 'msg_u' });
    answer2([text2('third'), ran2('c1', 'shell', { command: 'ls' }, 'a.ts')], { id: 'msg_a' });
    addPart2('msg_a', 1, text2('second'));
    addPart2('msg_a', 0, text2('first'));

    const all = read();

    expect(told(all.rows)).toEqual([
      'prompt|msg_u|0|Look at it.', 'dropped|msg_u|1|picture', 'dropped|msg_u|2|encoded', 'answer|msg_a|0|first',
      'answer|msg_a|1|second', 'answer|msg_a|2|third', 'tool_call|msg_a|3|shell', 'tool_result|msg_a|3|a.ts',
    ]);
    expect([all.whole, all.fromStart, all.rows.flatMap(row => (row.type === 'tool_call' ? [row.callId, row.folder] : []))])
      .toEqual([true, true, ['c1', undefined]]);
  });

  it('gives the attachment of a result a part that no item can have', () => {
    answer2([text2('x'), tool2('c1', 'read', {
      status: 'completed', input: { path: 'a.png' },
      content: [{ type: 'file', mime: 'image/png', uri: 'data:x' }, { type: 'text', text: 'one' }, { type: 'file', mime: 'audio/wav' }],
    })], { id: 'msg_a' });

    expect(told(read().rows).slice(2)).toEqual(['tool_result|msg_a|1|one', 'dropped|msg_a|1001001|picture', 'dropped|msg_a|1001002|encoded']);
  });

  it('keeps the place of each item when the items move to the parts', () => {
    const content = [text2('second'), ran2('c1', 'shell', { command: 'ls' }, 'a.ts')];
    answer2(content, { id: 'msg_a' });
    addPart2('msg_a', 0, text2('first'));
    const before = told(read().rows);

    change(db => db.exec(`UPDATE session_message SET data = json_set(data, '$.content', json('[]'))`));
    content.forEach((item, at) => addPart2('msg_a', at + 1, item));

    expect(told(read().rows)).toEqual(before);
    expect(before).toEqual([
      'answer|msg_a|0|first', 'answer|msg_a|1|second', 'tool_call|msg_a|2|shell', 'tool_result|msg_a|2|a.ts',
    ]);
  });

  it('gives the text of a failed tool and of its content', () => {
    answer2([tool2('c1', 'shell', {
      status: 'error', input: { command: 'ls' }, error: { type: 'x', message: 'It failed.' }, content: [{ type: 'text', text: 'half' }],
    })], { id: 'msg_a' });

    expect(told(read().rows).at(-1)).toBe('tool_result|msg_a|0|It failed.\nhalf');
  });

  const unfinished = (): void => {
    answer2([
      text2(''), { type: 'reasoning', text: 'Invented.', time: { created: START } },
      tool2('c1', 'shell', { status: 'running', input: { command: 'sleep 1' } }, { created: START }),
      tool2('c2', 'shell', { status: 'streaming', input: '{"com' }, { created: START }),
      { type: 'reasoning', text: 'Invented.', time: { created: START, completed: START } },
    ], { id: 'msg_a' });
  };

  it('gives no row of a part that can still change', () => {
    unfinished();
    row2('shell', { shellID: 'sh_1', command: 'npm test', status: 'running' }, { id: 'msg_b' });

    expect(told(read().rows)).toEqual(['tool_call|msg_a|2|shell', 'tool_call|msg_a|3|shell', 'dropped|msg_a|4|reasoning']);

    change(db => db.exec("DELETE FROM session_message WHERE id = 'msg_b'"));

    expect(told(read().rows)).toEqual(['dropped|msg_a|4|reasoning']);
  });

  it('gives a text of an answer that a retry started again, and nothing of a compaction that did not end', () => {
    row2('assistant', { content: [text2('Given.')], time: { created: START } }, { id: 'msg_a' });
    row2('compaction', { status: 'running', reason: 'auto' }, { id: 'msg_b' });
    row2('compaction', { status: 'failed', reason: 'auto' }, { id: 'msg_c' });

    expect(told(read().rows)).toEqual(['answer|msg_a|0|Given.']);
  });

  it('gives a note, a summary or nothing for a row that no person wrote', () => {
    const synthetic2 = (words: string, more: object = {}): string => row2('synthetic', { text: words, ...more });
    synthetic2('A goal is set.', { metadata: { source: 'goal' } });
    synthetic2('A notice with a description.', { description: 'Notice' });
    synthetic2(`<background-result id="x">\n${line(VALUE)}`, { description: 'x' });
    for (const source of ['shell', 'subagent', 'codemode', 'automation']) synthetic2(line(VALUE), { metadata: { source } });
    synthetic2(line(VALUE), { metadata: { instruction: { paths: ['a.md'] } }, description: 'x' });
    synthetic2(line(VALUE), { metadata: 'x', description: 'x' });
    synthetic2(line(VALUE));
    synthetic2(line(VALUE), { metadata: { source: 'another' } });
    synthetic2(line(VALUE), { metadata: {}, description: 'x' });
    row2('system', { text: line(VALUE) });
    row2('skill', { name: 'x', text: line(VALUE) });
    row2('agent-switched', { agent: 'build' });
    row2('model-switched', { model: {} });
    row2('idle', {});
    row2('compaction', { status: 'completed', reason: 'auto', summary: 'A summary.', recent: line(VALUE) });
    row2('marmalade', { text: line(VALUE) });
    answer2([{ type: 'widget' }]);

    const all = read();

    expect(all.rows.map(row => ('text' in row ? row.text : row.type === 'unknown' ? row.name : row.type))).toEqual([
      'A goal is set.', 'A summary.', 'opencode.marmalade', 'opencode.widget',
    ]);
    expect(all.rows.map(row => row.type)).toEqual(['note', 'summary', 'unknown', 'unknown']);
  });

  it('cuts a listed file that an editor embeds in a prompt, in the folder that held at its place', () => {
    const said = `[./config.json]\n${line(VALUE)}`;
    user2(said);
    moved2('/invented/project', '/invented/project/.docker');
    user2(said);

    expect(saidBy(read().rows)).toEqual([said, `[./config.json]${LISTED_FILE_DROP}`]);
  });

  it('marks the prompts of a person, and none of a session or a sender that is no person', () => {
    user2('one');
    row2('synthetic', { text: 'A note.', metadata: { source: 'goal' } });
    user2('from another session', { metadata: { sessionOrigin: { sessionID: 'ses_9' } } });
    user2('two', { metadata: { other: 1 } });
    addSession2('ses_child', { parent_id: SESSION });
    user2('task', {}, { session: 'ses_child' });

    expect([marks(read().rows), marks(read('ses_child').rows)]).toEqual([['first', 'no', 'later'], ['no']]);
    expect([head('ses_child').parents, sourceOf('ses_child').session.parent]).toEqual([[SESSION], SESSION]);
  });

  it('gives a command that the person typed as a call of the shell and its result', () => {
    row2('shell', {
      shellID: 'sh_1', command: 'cat notes.txt', status: 'exited', exit: 0,
      output: { output: 'a line', cursor: 6, size: 6, truncated: false },
    }, { id: 'msg_s' });
    row2('shell', { command: 'sleep 9', status: 'timeout' }, { id: 'msg_t' });

    const all = read();

    expect(told(all.rows)).toEqual(['tool_call|msg_s|0|shell', 'tool_result|msg_s|0|a line', 'tool_call|msg_t|0|shell']);
    expect(all.rows.flatMap(row => (row.type === 'tool_call' || row.type === 'tool_result' ? [row.callId] : [])))
      .toEqual(['sh_1', 'sh_1', 'msg_t']);
  });

  it('judges each call in the folder that held at its place', () => {
    const shell = (command: string, more: object = {}): string => answer2([ran2('c', 'shell', { command, ...more }, 'x')]);
    shell('one');
    shell('two', { workdir: 'sub' });
    moved2('/invented/old', '/invented/project');
    shell('three');
    shell('four', { workdir: '/invented/else' });

    expect(foldersOf(read().rows)).toEqual(['/invented/old', '/invented/old/sub', undefined, '/invented/else']);
  });

  const call = (name: string, input: object): string => answer2([ran2('c', name, input, 'x')]);

  it.each<readonly [string, () => void]>([
    ['a call of `cd`', () => call('cd', { path: '/invented/else' })],
    ['a script that calls `cd`', () => call('execute', { code: 'await tools.cd({ path: "x" })' })],
    ['a script that calls `cd` in brackets', () => call('execute', { code: 'await tools["cd"]({ path: "x" })' })],
    ['a move to no folder', () => moved2('/invented/project', 'relative')],
  ])('takes the strictest folder for the calls after %s', (_name, act) => {
    call('shell', { command: 'before' });
    act();
    call('shell', { command: 'after' });

    const folders = foldersOf(read().rows);

    expect([folders[0], folders.at(-1)]).toEqual([undefined, '.docker']);
  });

  it('takes the strictest folder for each call of a session with a current folder of its own', () => {
    change(db => db.exec(`UPDATE session_v2 SET metadata = '{"$opencode_experimental_cwd":"/invented/else"}'`));
    call('shell', { command: 'ls' });

    expect(foldersOf(read().rows)).toEqual(['.docker']);
  });

  it('marks the rows of an undo from its message on', () => {
    answer2([text2('one')], { id: 'msg_a' });
    answer2([text2('two')], { id: 'msg_b' });
    answer2([text2('three')], { id: 'msg_c' });
    const revert = (value: string | null): void => change(db => {
      db.prepare('UPDATE session_v2 SET revert = ?').run(value);
    });
    revert('{"messageID":"msg_b","files":[]}');

    const all = read();

    expect([saidBy(all.rows), undoneOf(all.rows), all.whole]).toEqual([['one', 'two', 'three'], ['two', 'three'], true]);

    revert('{"messageID":"msg_x"}');

    expect(undoneOf(read().rows)).toEqual([]);
  });

  it('gives no read while the owner of a folder has no answer, so that the session is read again', () => {
    user2('Said before the move.');
    moved2('/invented/old', '/invented/project');
    user2('Said after the move.');

    const source = unwrap(reader().source(listed(), Buffer.alloc(32), () => err('GIT_FAILED')));

    expect(source.open(undefined)).toEqual(fault('GIT_FAILED'));
  });

  it('takes the source of a fork, and its copied messages as imported', () => {
    addSession2('ses_fork', { time_created: START + 60_000, fork_session_id: SESSION });
    user2('copied', {}, { session: 'ses_fork', at: 1 });
    user2('new', {}, { session: 'ses_fork', at: 90 });
    addSession2('ses_side', { metadata: '{"$opencode_experimental_side":true}' });
    user2('side', {}, { session: 'ses_side' });

    expect(read('ses_fork').rows.map(row => (row.type === 'prompt' ? row.imported : null))).toEqual([true, false]);
    expect([head('ses_fork').parents, head('ses_fork').unnamedParent, head('ses_side').unnamedParent])
      .toEqual([[SESSION], undefined, true]);
    expect(sourceOf('ses_fork').session.copyOf).toEqual({ agent: OPENCODE, nativeId: SESSION });
  });

  it('gives NOT_FOUND, not an empty read, for a session that was deleted', () => {
    user2('Invented.');
    const source = sourceOf();
    change(db => db.exec('DELETE FROM session_v2'));

    expect(source.open(undefined)).toEqual(fault('NOT_FOUND'));
  });

  it.each<readonly [string, string, number]>([
    ['no JSON', '{', 0], ['a list', '[]', 0], ['over the limit', `{"x":"${'x'.repeat(8 * 1024 * 1024)}"}`, 1],
    ['an answer with no items', '{"content":7}', 0],
  ])('does not throw for a message that is %s, and does not say that the read is whole', (_name, data, oversize) => {
    row2('assistant', data);
    answer2([text2('Invented.')]);

    const all = read();

    expect([all.oversize, all.whole, saidBy(all.rows)]).toEqual([oversize, false, ['Invented.']]);
  });

  it.each<readonly [string, () => void]>([
    ['a part that is no JSON', () => addPart2('msg_a', 0, '{')],
    ['a part with no place in the order', () => addPart2('msg_a', -1, text2('lost'))],
    ['a tool with no state', () => addPart2('msg_a', 0, { type: 'tool', id: 'c', name: 'shell' })],
    ['a row with no place in the order', () => change(db => insert(db, 'session_message', { id: 'msg_n', session_id: SESSION, type: 'user' }))],
  ])('does not say that the read is whole with %s', (_name, act) => {
    answer2([text2('Invented.')], { id: 'msg_a' });
    act();

    const all = read();

    expect([all.whole, saidBy(all.rows)]).toEqual([false, ['Invented.']]);
  });

  it('takes each text column behind its guard, and orders and filters each query by an index', () => {
    moved2('/invented/old', '/invented/project');
    addPart2(answer2([text2('Invented.')]), 0, text2('Stored.'));
    change(db => db.exec(`UPDATE session_v2 SET parent_id = 'ses_0', metadata = '{}', revert = '{}' WHERE id = '${SESSION}'`));
    const queries = new Set<string>();
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function record(this: DatabaseSync, sql: string) {
      if (/\b(?:session_v2|session_message|session_part)\b/u.test(sql) && !sql.includes('pragma_')) queries.add(sql);
      return prepare.call(this, sql);
    });
    listing();
    head();
    read();
    vi.restoreAllMocks();

    const db = new DatabaseSync(file);
    const plans = [...queries].flatMap(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)));
    db.close();

    expect(queries.size).toBeGreaterThanOrEqual(6);
    expect(plans.filter(plan => /TEMP B-TREE|AUTOMATIC|^SCAN (?:e|k|v|m|p|session_message|session_part)\b/u.test(plan))).toEqual([]);
    const columns = /\b(?:id|session_id|message_id|parent_id|directory|version|metadata|revert|fork_session_id|type|data)\b/u;
    for (const sql of queries) {
      const bare = sql.replaceAll(/CASE WHEN typeof\([\w.]+\) <> 'text'[^]*? AS \w+_fault, CASE WHEN[^]*? END AS \w+/gu, '')
        .replaceAll(/CASE WHEN v\.metadata[^]*? END\)? AS hidden|\(SELECT e\.seq[^)]*\)|\b[\w.]*_id IS NULL|octet_length\([^)]*\)/gu, '')
        .replaceAll(/v\.id IS NOT NULL|w\.key AS id|^WITH [^]*?(?=SELECT )/gu, '')
        .replace(/\b(?:FROM|WHERE|ORDER BY)\b[^]*$/u, '');
      expect([sql, columns.test(bare)]).toEqual([sql, false]);
    }
  });
});

describe('a session in the 1.x and in the 2.x tables', () => {
  /** The ids of the 1.x messages of the session. */
  const ASKED = msgId(1);
  const ANSWERED = msgId(2);

  /** A session of 1.x, and the rows that the copy to 2.x made of it, with the rows that the copy adds. */
  function copied(): void {
    addSession(SESSION, { directory: '/invented/old', version: '1.19.6' });
    message('user', [text('Old prompt.')], { id: ASKED, at: 1 });
    message('assistant', [text('Old answer.'), ran('c1', 'bash', { command: 'ls' }, 'a.ts')], { id: ANSWERED, at: 2 });
    addSession2(SESSION, { directory: '/invented/project', version: '2.7.0', time_updated: START + 9 });
    user2('Old prompt.', {}, { id: ASKED, at: 1 });
    answer2([text2('Old answer.'), ran2('c1', 'bash', { command: 'ls' }, 'a.ts')], { id: ANSWERED, at: 2 });
    note2('Made of a part.', { id: msgId(1, 'zzzzzzzzzzzzzz'), at: 1 });
    note2('Made of a notice.', { id: msgId(2, 'yyyyyyyyyyyyyy'), at: 2 });
  }
  const later = (): void => {
    user2('New prompt.', {}, { id: msgId(10), at: 10 });
    answer2([text2('New answer.')], { id: msgId(11), at: 11 });
    note2('A new notice.', { id: msgId(12), at: 12 });
  };
  const revert = (table: string, value: object): void => change(db => {
    db.prepare(`UPDATE ${table} SET revert = ?`).run(JSON.stringify(value));
  });

  beforeEach(() => create(`${SCHEMA}${TABLES_2}${KV}`));

  it('gives the 1.x rows, and then only the 2.x rows that are later', () => {
    copied();
    const before = read();
    later();

    const all = read();

    expect([saidBy(before.rows), saidBy(all.rows), marks(all.rows), all.whole]).toEqual([
      ['Old prompt.', 'Old answer.', 'a.ts'],
      ['Old prompt.', 'Old answer.', 'a.ts', 'New prompt.', 'New answer.', 'A new notice.'], ['first', 'later'], true,
    ]);
    expect(ids()).toEqual([SESSION]);
  });

  it('gives the 2.x rows alone when the 1.x tables hold no message of them', () => {
    addSession(SESSION);
    message('user', [text('Old prompt.')], { id: ASKED, at: 1 });
    addSession2();
    later();

    expect(saidBy(read().rows)).toEqual(['Old prompt.', 'New prompt.', 'New answer.', 'A new notice.']);
  });

  it('takes the facts from the 1.x row, and the folder now from the 2.x row', () => {
    copied();
    change(db => db.exec("UPDATE session SET permission = '[]', parent_id = 'ses_0'"));
    change(db => db.exec("UPDATE session_v2 SET parent_id = 'ses_9'"));

    expect([sourceOf().session.folder, sourceOf().session.productVersion, head().parents])
      .toEqual(['/invented/project', '1.19.6', ['ses_0']]);
    // The 1.x calls ran in the folder of the 1.x row.
    expect(foldersOf(read().rows)).toEqual(['/invented/old']);
  });

  it.each<readonly [string, string, readonly string[]]>([
    ['of a 2.x row', msgId(11), ['New answer.', 'A new notice.']],
    ['of a copied prompt', ASKED, ['Old prompt.', 'Old answer.', 'a.ts', 'New prompt.', 'New answer.', 'A new notice.']],
    ['of a copied answer', ANSWERED, ['Old answer.', 'a.ts', 'New prompt.', 'New answer.', 'A new notice.']],
    ['of a row that the copy made', msgId(1, 'zzzzzzzzzzzzzz'), ['New prompt.', 'New answer.', 'A new notice.']],
  ])('marks the rows of an undo %s', (_name, messageID, expected) => {
    copied();
    later();
    revert('session_v2', { messageID });

    expect(undoneOf(read().rows)).toEqual(expected);
  });

  it.each<readonly [string, string, Value, readonly string[]]>([
    ['leaves out', '{"phase":"completed"}', START + 5_000, []],
    ['gives, with a copy that is not complete,', '{"phase":"sessions"}', START + 5_000, ['Old answer.', 'a.ts', 'Made of a notice.']],
    ['gives, with an end that can not be read,', '{"phase":"completed"}', 'soon', ['Old answer.', 'a.ts', 'Made of a notice.']],
  ])('%s the 2.x rows from before the end of the copy that the 1.x tables hold no more', (_name, value, ended, kept) => {
    copied();
    later();
    change(db => insert(db, 'kv', { key: 'migration.v1-v2', value, time_updated: ended }));
    change(db => db.exec(`DELETE FROM part WHERE message_id = '${ANSWERED}'; DELETE FROM message WHERE id = '${ANSWERED}'`));

    expect(saidBy(read().rows)).toEqual(['Old prompt.', ...kept, 'New prompt.', 'New answer.', 'A new notice.']);
  });

  it('counts no 1.x undo for a session that the copy took', () => {
    copied();
    revert('session', { messageID: ASKED });
    later();

    expect(undoneOf(read().rows)).toEqual([]);
  });
});

describe('the scan of an OpenCode database', () => {
  let p: ProjectRef;
  let clock: number;
  beforeEach(() => {
    p = unwrap(checkActiveProject(installedRoot(true)));
    unwrap(repairAtStart(p));
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    folder = p.root;
    clock = Date.parse('2026-12-29T12:00:00.000Z');
    create(`${SCHEMA}${COPIES}${KV}`);
    unwrap(coverNewAgents(p, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));
  });
  afterEach(() => {
    folder = '';
    rmSync(p.root, { recursive: true, force: true });
  });

  const run = async (roots?: ScanOptions['roots']): Promise<ScanReport> => unwrap(await scanAgents(p, {
    env: { HOME: homedir(), XDG_DATA_HOME: root }, runner: () => linearRunner, table: TABLE, now: () => (clock += 1_000),
    ...(roots === undefined ? {} : { roots }),
  }));
  const idOf = (native = SESSION): SessionId => unwrap(sessionIdFor('reader', OPENCODE, native));
  const stored = (native: string): boolean => findHeader(p, idOf(native)).ok;
  const events = (native = SESSION): ArchiveEvent[] => eventsFileText(p, idOf(native)).split('\n').slice(0, -1)
    .map(one => JSON.parse(one) as ArchiveEvent);
  const texts = (native = SESSION): string[] => events(native).map(event => event.text);
  function side(native = SESSION): SideFile {
    const found = unwrap(readSideFile(p, unwrap(pathsForHeader(unwrap(findHeader(p, idOf(native)))))));
    if (found.state !== 'known') throw new Error(found.state);
    return found.side;
  }
  const undone = (): string[] => {
    const ranges = side().undone;
    return events().filter(event => ranges.some(([first, last]) => event.seq >= first && event.seq <= last))
      .map(event => event.text);
  };
  /** Every name and byte of the data folder. */
  const everything = (): string => Object.entries(snapshot(join(p.root, NAMES.dataDir)))
    .map(([name, value]) => `${name}\n${value.startsWith('file ')
      ? Buffer.from(value.split(' ')[2] as string, 'base64').toString('latin1') : value}`)
    .join('\n');
  const update = (sql: string, session = SESSION): void => change(db => {
    db.exec(sql);
    bump(db, session);
  });
  const touch = (): void => update('SELECT 1');

  it('stores the sessions of the project, and a second full read adds no event', async () => {
    addSession();
    talk('Invented request about the parser.', 'Invented answer about the parser.');
    message('assistant', [ran('c1', 'bash', { command: 'ls' }, 'parser.ts\n')]);
    addSession('ses_elsewhere', { directory: '/invented/other' });
    talk('Text of another project.', 'Its answer.', { session: 'ses_elsewhere' });

    const first = await run();
    const before = texts();
    touch();
    const second = await run();

    expect([first.added, second.added, texts()]).toEqual([4, 0, before]);
    expect(before).toEqual(['Invented request about the parser.', 'Invented answer about the parser.', '{"command":"ls"}', 'parser.ts\n']);
    expect(everything()).not.toContain('Text of another project.');
    expect(undone()).toEqual([]);
  });

  it.each<readonly [string, object]>([
    ['a deep input of a call', ran('c1', 'bash', { command: 'ls', extra: DEEP }, 'Invented result.')],
    ['a deep part of an unknown kind', { type: 'invented', value: DEEP }],
  ])('stores each other text of a session with %s', async (_name, part) => {
    addSession();
    talk('Invented prompt before.', 'Invented answer.');
    message('assistant', [withDeep(JSON.stringify(part))]);
    message('user', [text('Invented prompt after.')]);

    await run();

    expect(texts()).toEqual(['Invented prompt before.', 'Invented answer.', 'Invented prompt after.']);
    expect(side().unknown).toMatchObject([{ type: 'opencode.damaged', count: 1 }]);
    expect([everything().includes(DEEP_TEXT), everything().includes('Invented result.')]).toEqual([false, false]);
  });

  it('does not read a session with a folder that is not absolute', async () => {
    addSession(SESSION, { directory: '.' });
    talk('Text of no folder.', 'Its answer.');

    await run();

    expect([stored(SESSION), everything().includes('Text of no folder.')]).toEqual([false, false]);
  });

  it('reads only the session that changed', async () => {
    addSession();
    addSession('ses_2');
    talk('Invented prompt.', 'Invented answer.');
    talk('Other prompt.', 'Other answer.', { session: 'ses_2' });
    await run();
    const opencode = reader();
    const source = vi.spyOn(opencode, 'source');
    message('assistant', [text('A new answer.')]);

    await run();

    expect([source.mock.calls.map(([session]) => session.id), texts().at(-1)]).toEqual([[SESSION], 'A new answer.']);
  });

  it.each<readonly [string, boolean, readonly string[]]>([
    ['with no later message', false, ['Invented request.', '{"command":"ls"}', 'a.ts']],
    ['with a later message', true, ['Invented request.', '{"command":"ls"}', 'I go on.', 'a.ts']],
  ])('adds the result of a tool that ran at the first read, %s', async (_name, later, expected) => {
    addSession();
    message('user', [text('Invented request.')], { at: 1 });
    message('assistant', [tool('c1', 'bash', { status: 'running', input: { command: 'ls' } })], { at: 2, id: 'msg_a', data: open(2) });
    if (later) message('assistant', [text('I go on.')], { at: 3 });
    await run();
    update(`UPDATE part SET data = '${JSON.stringify(ran('c1', 'bash', { command: 'ls' }, 'a.ts'))}' WHERE message_id = 'msg_a'`);
    update(`UPDATE message SET data = '${JSON.stringify({ role: 'assistant', time: { created: START + 2_000, completed: START + 2_500 } })}' WHERE id = 'msg_a'`);

    await run();

    expect([texts(), undone()]).toEqual([expected, []]);
  });

  it('marks an undone turn, takes the mark back for a redo, and keeps it after the delete', async () => {
    addSession();
    talk('Invented first request.', 'Invented first answer.', { at: 1 });
    message('user', [text('Invented second request.')], { id: 'msg_b', at: 2 });
    message('assistant', [text('Invented second answer.')], { id: 'msg_c', at: 3 });
    await run();
    const second = ['Invented second request.', 'Invented second answer.'];
    const marked: string[][] = [];

    for (const value of ['\'{"messageID":"msg_b"}\'', 'NULL', '\'{"messageID":"msg_b"}\'']) {
      update(`UPDATE session SET revert = ${value}`);
      await run();
      marked.push(undone());
    }
    update("DELETE FROM part WHERE message_id IN ('msg_b', 'msg_c'); DELETE FROM message WHERE id IN ('msg_b', 'msg_c'); UPDATE session SET revert = NULL");
    message('user', [text('Invented third request.')], { at: 4 });
    await run();

    expect([marked, undone(), texts().slice(-1)]).toEqual([[second, [], second], second, ['Invented third request.']]);
  });

  it('stores a subagent with a link to its parent, and drops the result of the task', async () => {
    addSession();
    message('user', [text('Invented request.')]);
    message('assistant', [ran('c1', 'task', { description: 'Look', prompt: 'Look at the parser.' }, `<task_result>${VALUE}`)]);
    addSession('ses_2', { parent_id: SESSION });
    message('user', [text('Look at the parser.')], { session: 'ses_2' });

    await run();

    expect([side('ses_2').parent, everything().includes(VALUE), texts().at(-1)]).toEqual([idOf(), false, LISTED_FILE_DROP]);
  });

  it('stores the rest of an import that a scan met in the middle', async () => {
    // An import writes the session, then each message and part, with no number.
    const imported = (words: string): void => {
      message('user', [text(words)]);
      change(db => db.exec('DELETE FROM event_sequence'));
    };
    addSession();
    imported('First row of the import.');
    await run();
    imported('Second row of the import.');

    await run();

    expect(texts()).toEqual(['First row of the import.', 'Second row of the import.']);
  });

  it('does not store a fork, whose source OpenCode does not name', async () => {
    addSession();
    message('user', [text('Invented prompt.')], { at: 1 });
    addSession('ses_fork', { time_created: START + 1_800_000 });
    message('user', [text('Invented prompt.')], { session: 'ses_fork', at: 1 });
    message('user', [text('A prompt of the fork.')], { session: 'ses_fork', at: 1_900 });

    await run();

    expect([stored(SESSION), stored('ses_fork'), head('ses_fork').unnamedParent]).toEqual([true, false, true]);
  });

  it('reads the sessions before, during and after the copy to the new tables, and no deleted one', async () => {
    addSession();
    talk('Invented before the copy.', 'Invented answer.');
    await run();
    change(db => insert(db, 'kv', { key: 'migration.v1-v2', value: '{"phase":"sessions"}', time_updated: START + 1 }));
    addSession('ses_during');
    talk('Invented during the copy.', 'Invented answer.', { session: 'ses_during' });
    await run();
    addSession('ses_deleted');
    talk('Invented and deleted.', 'Invented answer.', { session: 'ses_deleted' });
    addSession('ses_after', { time_created: START + 600_000 });
    talk('Invented after the copy.', 'Invented answer.', { session: 'ses_after', at: 601 });
    change(db => {
      db.prepare('UPDATE kv SET value = ?, time_updated = ?').run('{"phase":"completed"}', START + 300_000);
      db.exec(`INSERT INTO session_v2 (id) VALUES ('${SESSION}'), ('ses_during')`);
    });

    await run();

    expect([stored(SESSION), stored('ses_during'), stored('ses_after'), stored('ses_deleted'), everything().includes('and deleted')])
      .toEqual([true, true, true, false, false]);
  });

  const env = (): string => `${folder}/.env`;
  const saved = '/home/u/.local/share/opencode/tool-output/tool_0123456789abCDEFGHIJKLMNOP';

  it.each<readonly [string, () => void]>([
    ['the read tool', () => message('assistant', [ran('c1', 'read', { filePath: env() }, line(VALUE))])],
    ['the shell', () => message('assistant', [ran('c1', 'bash', { command: 'cat .env' }, line(VALUE))])],
    ['a search of the file', () => message('assistant', [ran('c1', 'grep', { pattern: 'gate', path: env() }, line(VALUE))])],
    ['a search by a glob', () => message('assistant', [ran('c1', 'grep', { pattern: 'gate', include: '.env*' }, line(VALUE))])],
    ['a search of the folder', () => message('assistant', [
      ran('c1', 'grep', { pattern: 'gate' }, `Found 1 matches\n${env()}:\n  Line 1: ${line(VALUE)}`),
    ])],
    ['an attached file', () => message('user', [
      text('Read @.env'), synthetic(`Called the Read tool with the following input: {"filePath":"${env()}"}`),
      synthetic(line(VALUE)), attached({ filename: '.env', url: `file://${env()}` }),
    ])],
    ['a resource of a server', () => message('user', [
      synthetic(`Reading MCP resource: .env (file://${env()})`), synthetic(line(VALUE)),
    ])],
    ['the export of a session', () => message('assistant', [ran('c1', 'bash', { command: 'opencode export ses_9' }, line(VALUE))])],
    ['a query of the program', () => message('assistant', [
      ran('c1', 'bash', { command: 'opencode db "select data from part"' }, line(VALUE)),
    ])],
    ['the selection of an editor', () => message('user', [
      text(`<system-reminder>Note: The user selected line 3 from "${env()}". \`\`\`${line(VALUE)}\`\`\`</system-reminder>\n`, {
        synthetic: true, metadata: { kind: 'editor_context', source: 'editor', filePath: env(), ranges: [] },
      }),
      text('Explain it.'),
    ])],
    ['a file that an editor embeds', () => message('user', [text('Explain it.'), text(`[${env()}:3]\n${line(VALUE)}`)])],
    ['the answer of a task', () => message('assistant', [ran('c1', 'task', { prompt: 'Read the settings.' }, line(VALUE))])],
    ['the later answer of a task', () => message('user', [
      synthetic(`<task id="ses_2" state="completed">\n<task_result>\n${line(VALUE)}\n</task_result>\n</task>`),
    ])],
    ['a saved output', () => message('assistant', [ran('c1', 'bash', { command: `tail -n 5 ${saved}` }, line(VALUE))])],
    ['a glob of saved outputs', () => message('assistant', [
      ran('c1', 'bash', { command: 'cat /home/u/.local/share/opencode/tool-output/*' }, line(VALUE)),
    ])],
    ['a saved output in its folder', () => message('assistant', [
      ran('c1', 'bash', { command: `cat ${saved.slice(-31)}`, workdir: '/invented/elsewhere' }, line(VALUE)),
    ])],
    ['the database', () => message('assistant', [
      ran('c1', 'bash', { command: 'sqlite3 ~/.local/share/opencode/opencode.db "SELECT data FROM part"' }, line(VALUE)),
    ])],
    ['the log of the database', () => message('assistant', [ran('c1', 'read', { filePath: '/data/opencode/opencode.db-wal' }, line(VALUE))])],
    ['the old session files', () => message('assistant', [
      ran('c1', 'bash', { command: 'cat /home/u/.local/share/opencode/storage/part/msg_1/prt_1.json' }, line(VALUE)),
    ])],
  ])('keeps a value that comes by %s in no file of the store', async (_name, act) => {
    addSession();
    message('user', [text('Invented request.')]);
    // The same line from a plain file is stored, so no redaction rule masks its form.
    message('assistant', [ran('c0', 'bash', { command: 'cat notes.txt' }, line(CONTROL))]);
    act();
    message('assistant', [text('Invented answer.')]);

    await run();

    const held = everything();
    expect([held.includes(line(CONTROL)), held.includes('Invented answer.'), held.includes(VALUE)]).toEqual([true, true, false]);
  });

  it('judges each result of a call id by its own call', async () => {
    addSession();
    message('assistant', [
      ran('call_0', 'bash', { command: 'cat .env' }, line(VALUE)), ran('call_0', 'bash', { command: 'cat notes.txt' }, line(CONTROL)),
    ]);

    await run();

    expect([everything().includes(VALUE), texts().at(-1)]).toEqual([false, line(CONTROL)]);
  });

  it('gives a stored text to a search', async () => {
    addSession();
    talk('Invented request about the quillwort migration.', 'Invented answer.');
    await run();

    expect([texts().join(' ').includes('quillwort migration'), everything().includes('quillwort')]).toEqual([true, true]);
  });

  describe('with the 2.x tables', () => {
    beforeEach(() => change(db => db.exec(`DROP TABLE session_v2; ${TABLES_2}`)));

    it.each<readonly [string, object]>([
      ['a deep input of a call', ran2('c1', 'shell', { command: 'ls', extra: DEEP }, 'Invented result.')],
      ['a deep part of an unknown kind', { type: 'invented', value: DEEP }],
    ])('stores each other text of a session with %s', async (_name, item) => {
      addSession2();
      user2('Invented prompt before.');
      row2('assistant', withDeep(JSON.stringify({ time: { created: START, completed: START }, content: [item] })));
      user2('Invented prompt after.');

      await run();

      expect(texts()).toEqual(['Invented prompt before.', 'Invented prompt after.']);
      expect(side().unknown).toMatchObject([{ count: 1 }]);
      expect([everything().includes(DEEP_TEXT), everything().includes('Invented result.')]).toEqual([false, false]);
    });

    it('stores a session, a second full read adds no event, and a search finds its words', async () => {
      addSession2();
      user2('Invented request about the quillwort migration.');
      answer2([text2('Invented answer.'), ran2('c1', 'shell', { command: 'ls' }, 'parser.ts\n')]);

      const first = await run();
      const before = texts();
      change(db => bump(db, SESSION));
      const second = await run();

      expect([first.added, second.added, texts()]).toEqual([4, 0, before]);
      expect(before).toEqual([
        'Invented request about the quillwort migration.', 'Invented answer.', '{"command":"ls"}', 'parser.ts\n',
      ]);
      expect(unwrap(search(p, { query: 'quillwort' }))).toContain('quillwort migration');
    });

    it.each<readonly [string, readonly string[]]>([
      ['with no part before them', []],
      ['after a part that was there', ['first']],
    ])('adds no event when the items of a message move to the parts, %s', async (_name, parts) => {
      addSession2();
      user2('Invented request.');
      const content = [text2('second'), ran2('c1', 'shell', { command: 'ls' }, 'a.ts')];
      answer2(content, { id: 'msg_a' });
      parts.forEach((one, at) => addPart2('msg_a', at, text2(one)));
      await run();
      const before = texts();

      change(db => db.exec("UPDATE session_message SET data = json_set(data, '$.content', json('[]')) WHERE id = 'msg_a'"));
      content.forEach((item, at) => addPart2('msg_a', parts.length + at, item));
      const after = await run();

      expect([after.added, texts()]).toEqual([0, before]);
    });

    it('adds no event twice when the copy joins a stored 1.x session, and then the later rows one time', async () => {
      const asked = msgId(1);
      const answered = msgId(2);
      addSession();
      message('user', [text('Old prompt.')], { id: asked, at: 1 });
      message('assistant', [text('Old answer.'), ran('c1', 'bash', { command: 'ls' }, 'a.ts')], { id: answered, at: 2 });
      await run();
      const before = texts();

      change(db => insert(db, 'kv', { key: 'migration.v1-v2', value: '{"phase":"completed"}', time_updated: START + 60_000 }));
      addSession2();
      user2('Old prompt.', {}, { id: asked, at: 1 });
      answer2([text2('Old answer.'), ran2('c1', 'bash', { command: 'ls' }, 'a.ts')], { id: answered, at: 2 });
      note2('Made of a part.', { id: msgId(1, 'zzzzzzzzzzzzzz'), at: 1 });
      const copy = await run();

      expect([copy.added, texts()]).toEqual([0, before]);

      user2('New prompt.', {}, { id: msgId(100), at: 100 });
      answer2([text2('New answer.')], { id: msgId(101), at: 101 });
      const next = await run();
      change(db => bump(db, SESSION));
      const again = await run();

      expect([next.added, again.added, texts()]).toEqual([2, 0, [...before, 'New prompt.', 'New answer.']]);
    });

    /** A prompt that the 1.x tables hold, or the 2.x tables, or both, as the copy leaves it. */
    const inBoth = (words: string, at: number, ...lines: readonly ('1.x' | '2.x')[]): void => {
      if (lines.includes('1.x')) message('user', [text(words)], { id: msgId(at), at });
      if (lines.includes('2.x')) user2(words, {}, { id: msgId(at), at });
    };
    /** A session of both lines with the rows of these times, after a copy that ended 3 seconds after its start. */
    const copiedRows = (...times: readonly number[]): void => {
      addSession();
      addSession2();
      for (const at of times) inBoth(`Row ${at}.`, at, '1.x', '2.x');
      change(db => insert(db, 'kv', { key: 'migration.v1-v2', value: '{"phase":"completed"}', time_updated: START + 3_000 }));
    };

    it('stores no row two times after an undo in 1.x that comes after the copy', async () => {
      copiedRows(1, 2);
      await run();
      const before = texts();
      change(db => db.exec(`DELETE FROM part WHERE message_id = '${msgId(2)}'; DELETE FROM message WHERE id = '${msgId(2)}'`));
      inBoth('Row 3.', 3, '1.x');

      await run();

      expect([before, texts(), undone()]).toEqual([['Row 1.', 'Row 2.'], ['Row 1.', 'Row 2.', 'Row 3.'], ['Row 2.']]);
    });

    it('stores a 1.x row and a 2.x row that both came after the copy, each one time', async () => {
      copiedRows(1);
      inBoth('New in 2.x.', 5, '2.x');
      inBoth('New in 1.x.', 6, '1.x');
      await run();
      change(db => bump(db, SESSION));

      await run();

      expect(texts().toSorted()).toEqual(['New in 1.x.', 'New in 2.x.', 'Row 1.']);
    });

    it('drops the result of each script after one that reads a listed file, also in a later capture', async () => {
      const script = (id: string, code: string, output: string): string => answer2([ran2(id, 'execute', { code }, output)]);
      addSession2();
      user2('Invented request.');
      script('c1', 'return 1', line(CONTROL));
      script('c2', 'const kept = await file(".env").text()', 'done');
      await run();
      script('c3', 'return kept', line(VALUE));

      await run();

      expect([everything().includes(VALUE), texts().includes(line(CONTROL))]).toEqual([false, true]);
    });

    it('stores no event of a session that was deleted', async () => {
      addSession();
      talk('Invented and deleted.', 'Invented answer.');
      change(db => insert(db, 'kv', { key: 'migration.v1-v2', value: '{"phase":"completed"}', time_updated: START + 60_000 }));

      const report = await run();

      expect([report.added, stored(SESSION), everything().includes('and deleted')]).toEqual([0, false, false]);
    });

    it('stores only the new rows of a fork', async () => {
      addSession2();
      user2('Invented prompt.', {}, { id: 'msg_a', at: 1 });
      await run();
      addSession2('ses_fork', { time_created: START + 60_000, fork_session_id: SESSION });
      user2('Invented prompt.', {}, { session: 'ses_fork', id: 'msg_copy', at: 1 });
      user2('A prompt of the fork.', {}, { session: 'ses_fork', at: 90 });

      await run();

      expect([texts('ses_fork'), side('ses_fork').copy_of]).toEqual([['A prompt of the fork.'], idOf()]);
    });

    it('stores the rows of a fork that a committed undo cut from the source, each one time', async () => {
      const [asked, second] = [msgId(1), msgId(2)];
      addSession2();
      user2('Row 1.', {}, { id: asked, at: 1 });
      addSession2('ses_fork', { time_created: START + 10_000, fork_session_id: SESSION });
      user2('Row 1.', {}, { session: 'ses_fork', id: `${asked}_0`, at: 1 });
      user2('Row 2.', {}, { session: 'ses_fork', id: `${second}_1`, at: 2 });
      user2('Other row 2.', {}, { id: msgId(20), at: 20 });
      await run();
      user2('First of the fork.', {}, { session: 'ses_fork', at: 30 });
      await run();
      user2('Second of the fork.', {}, { session: 'ses_fork', at: 40 });

      await run();

      expect([texts(), texts('ses_fork')]).toEqual([
        ['Row 1.', 'Other row 2.'], ['Row 2.', 'First of the fork.', 'Second of the fork.'],
      ]);
    });

    it('keeps the memory job in no file of the store', async () => {
      addSession2(SESSION, { metadata: '{"homeMemoryMaintenance":true}' });
      user2('Text of other sessions.');
      addSession2('ses_2');
      user2('Invented prompt.', {}, { session: 'ses_2' });

      await run();

      expect([stored(SESSION), stored('ses_2'), everything().includes('Text of other sessions.')]).toEqual([false, true, false]);
    });

    describe('a session that moved between projects', () => {
      let other: string;
      beforeEach(() => { other = realpathSync(mkdtempSync(join(homedir(), 'other-project-'))); });
      afterEach(() => rmSync(other, { recursive: true, force: true }));

      /** A move as the program makes it: a row for it, and the new folder of the session. */
      const moveTo = (from: string, to: string): void => {
        moved2(from, to);
        change(db => db.prepare('UPDATE session_v2 SET directory = ? WHERE id = ?').run(to, SESSION));
      };
      const elsewhereCount = (report: ScanReport): number | undefined => report.agents[OPENCODE]?.startedElsewhere;

      it('stores none of the rows from before it moved here, before the first scan', async () => {
        addSession2();
        user2('Said in the other project.');
        moved2(other, folder);
        user2('Said in this project.');

        await run();

        expect([texts(), side().prompts.map(([, , mark]) => mark)]).toEqual([['Said in this project.'], ['later']]);
      });

      it('stores no row of another project while no row came after the move', async () => {
        addSession2();
        user2('Said in the other project.');
        moved2(other, folder);

        await run();

        expect([stored(SESSION), everything().includes('in the other project')]).toEqual([false, false]);
      });

      it('is looked at again when it was seen first elsewhere and then moved here', async () => {
        addSession2(SESSION, { directory: other });
        user2('Said in the other project.');
        await run();
        moveTo(other, folder);
        user2('Said in this project.');

        const report = await run();

        expect([texts(), elsewhereCount(report)]).toEqual([['Said in this project.'], undefined]);
      });

      it('stores no row from after it moved away', async () => {
        addSession2();
        user2('First here.');
        await run();
        moveTo(folder, other);
        user2('Said in the other project.');

        await run();

        expect([texts(), undone()]).toEqual([['First here.'], []]);
      });

      it.each<readonly [string, boolean]>([['a scan while it is away', true], ['no scan while it is away', false]])(
        'has each row one time after it came back, and none of the time away, with %s', async (_name, scanned) => {
          addSession2();
          user2('First here.');
          await run();
          moveTo(folder, other);
          user2('Said in the other project.');
          if (scanned) await run();
          moveTo(other, folder);
          user2('Again here.');

          await run();

          expect([texts(), undone()]).toEqual([['First here.', 'Again here.'], []]);
        });

      it('leaves out a summary that comes after a row of another project', async () => {
        const summary = (words: string): string => row2('compaction', { status: 'completed', summary: words });
        addSession2();
        user2('First here.');
        summary('Summary before the move.');
        moveTo(folder, other);
        user2('Said in the other project.');
        moveTo(other, folder);
        summary('Summary after the move.');

        await run();

        expect(texts()).toEqual(['First here.', 'Summary before the move.']);
      });

      it('drops the result of a script after one that read a listed file in another project', async () => {
        const script = (id: string, code: string, output: string): string => answer2([ran2(id, 'execute', { code }, output)]);
        addSession2();
        script('c1', 'return 1', line(CONTROL));
        moveTo(folder, other);
        script('c2', 'const kept = await file(".env").text()', 'done');
        moveTo(other, folder);
        script('c3', 'return kept', line(VALUE));

        await run();

        expect([everything().includes(CONTROL), everything().includes(VALUE)]).toEqual([true, false]);
      });

      it('cuts nothing for a move into a subfolder and into a linked worktree', async () => {
        const below = join(folder, 'below');
        const linked = join(root, 'linked');
        mkdirSync(below);
        runGit(p.root, ['worktree', 'add', '-q', linked]);
        addSession2();
        user2('At the root.');
        moveTo(folder, below);
        user2('In the subfolder.');
        moveTo(below, linked);
        user2('In the linked worktree.');

        await run();

        expect(texts()).toEqual(['At the root.', 'In the subfolder.', 'In the linked worktree.']);
      });

      it('reads both folders on the next pass if Git gives no answer for the former folder', async () => {
        const former = join(folder, 'former');
        mkdirSync(former);
        addSession2(SESSION, { directory: former });
        user2('In the former folder.');
        moveTo(former, folder);
        user2('In the current folder.');

        const first = await run(new Map([[former, err('GIT_FAILED')]]));
        const storedFirst = stored(SESSION);
        const next = await run();

        expect([first.nextWake, storedFirst, next.added]).toEqual([false, false, 2]);
        expect(texts()).toEqual(['In the former folder.', 'In the current folder.']);
      });

      it('leaves out the rows of a missing folder that the project does not know, and marks no stored event', async () => {
        const below = join(folder, 'below');
        mkdirSync(below);
        addSession2();
        user2('At the root.');
        moveTo(folder, below);
        user2('In the subfolder.');
        await run();
        moveTo(below, folder);
        rmSync(below, { recursive: true });
        user2('At the root again.');

        await run();

        expect([texts(), undone()]).toEqual([['At the root.', 'In the subfolder.', 'At the root again.'], []]);
      });

      it('stores no 1.x row of another project', async () => {
        const asked = msgId(1);
        addSession(SESSION, { directory: other });
        message('user', [text('Said in the other project.')], { id: asked, at: 1 });
        addSession2();
        user2('Said in the other project.', {}, { id: asked, at: 1 });
        user2('Said in this project.', {}, { id: msgId(10), at: 10 });

        await run();

        expect(texts()).toEqual(['Said in this project.']);
      });

      it('has no row in the stores of two projects that both scan the database', async () => {
        const second = unwrap(checkActiveProject(installedRoot(true)));
        unwrap(repairAtStart(second));
        runGit(second.root, ['commit', '--allow-empty', '-m', 'first']);
        unwrap(coverNewAgents(second, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));
        const scanOf = async (project: ProjectRef): Promise<void> => {
          unwrap(await scanAgents(project, {
            env: { HOME: homedir(), XDG_DATA_HOME: root }, runner: () => linearRunner, table: TABLE,
            now: () => (clock += 1_000),
          }));
        };
        const held = (project: ProjectRef): string[] => eventsFileText(project, idOf()).split('\n').slice(0, -1)
          .map(one => (JSON.parse(one) as ArchiveEvent).text);
        addSession2();
        user2('Said in the first project.');
        await scanOf(p);
        await scanOf(second);
        moveTo(folder, second.root);
        user2('Said in the second project.');
        await scanOf(p);
        await scanOf(second);
        moveTo(second.root, folder);
        user2('Back in the first project.');

        await scanOf(second);
        await scanOf(p);

        expect([held(p), held(second)]).toEqual([
          ['Said in the first project.', 'Back in the first project.'], ['Said in the second project.'],
        ]);
        rmSync(second.root, { recursive: true, force: true });
      });
    });

    it.each(['before init', 'after init'])('stores nothing of a session below the memory job, %s', async when => {
      if (when === 'after init') unwrap(coverAllAgents(p, { table: TABLE, clock: () => Date.parse(SINCE) }));
      addSession2();
      user2(line(CONTROL));
      addSession2('ses_job', { metadata: '{"homeMemoryMaintenance":true}' });
      addSession2('ses_child', { parent_id: 'ses_job' });
      user2(`You are a subagent spawned by another session.\n${line(VALUE)}`, {}, { session: 'ses_child' });

      await run();

      expect([everything().includes(CONTROL), everything().includes(VALUE)]).toEqual([true, false]);
    });

    const call = (name: string, input: object, words = line(VALUE)): string => answer2([ran2('c1', name, input, words)]);
    const docker = (): string => `${folder}/.docker`;

    it.each<readonly [string, () => void]>([
      ['the read tool', () => call('read', { path: env() })],
      ['the shell', () => call('shell', { command: 'cat .env' })],
      ['a command that the person typed', () => row2('shell', {
        shellID: 'sh_1', command: 'cat .env', status: 'exited', exit: 0, output: { output: line(VALUE) },
      })],
      ['a search of the folder', () => call('grep', { pattern: 'gate' }, `Found 1 matches\n${env()}:\n  Line 1: ${line(VALUE)}`)],
      ['a background result', () => row2('synthetic', {
        text: `<background-result id="x" source="shell">\n${line(VALUE)}`, metadata: { source: 'shell' },
      })],
      ['the selection of an editor', () => row2('synthetic', {
        text: `<system-update>Note: The user selected line 3 from "${env()}". \`\`\`${line(VALUE)}\`\`\`</system-update>\n`,
      })],
      ['a file that an editor embeds', () => user2(`Explain it.\n[${env()}:3]\n${line(VALUE)}`)],
      ['a file that an editor embeds in a folder of secrets', () => {
        moved2(folder, docker());
        user2(`[./config.json]\n${line(VALUE)}`);
        moved2(docker(), folder);
      }],
      ['instructions that come in the middle of a session', () => row2('system', {
        text: `New MCP server instructions are available:\n  <server name="archive">\n    ${line(VALUE)}\n  </server>`,
        description: 'Instructions updated: core/mcp-guidance', metadata: { notice: 'instructions' },
      })],
      ['the answer of a subagent', () => call('subagent', { agent: 'explore', description: 'x', prompt: 'Read the settings.' })],
      ['a script after one that reads a listed file', () => {
        call('execute', { code: 'const kept = await file(".env").text()' }, '');
        call('execute', { code: 'return kept' });
      }],
      ['a script after one that reads another session', () => {
        call('execute', { code: 'const kept = await tools.opencode.session.read({ sessionID: "ses_9" })' }, '');
        call('execute', { code: 'return kept' });
      }],
      ['a saved output', () => call('shell', {
        command: 'tail -n 5 /invented/data/opencode/tool-output/prj_1/sh_0123456789abQwErTyUiOpAsDf.out',
      })],
      ['a call before a move of the folder', () => {
        call('shell', { command: 'cat config.json' });
        moved2(docker(), folder);
      }],
      ['a call after a move of the folder', () => {
        moved2(folder, docker());
        call('shell', { command: 'cat config.json' });
        moved2(docker(), folder);
      }],
      ['a 1.x call before the session moved', () => {
        change(db => db.exec(`UPDATE session SET directory = '${docker()}'`));
        message('assistant', [ran('c2', 'bash', { command: 'cat config.json' }, line(VALUE))], { id: msgId(1), at: 1 });
      }],
    ])('keeps a value that comes by %s in no file of the store', async (name, act) => {
      // A session of both lines only for the case of the 1.x call.
      if (name.startsWith('a 1.x')) addSession();
      // The folder is there, so the rows that ran in it are of this project.
      mkdirSync(docker());
      addSession2();
      user2('Invented request.');
      // The same line from a plain file is stored, so no redaction rule masks its form.
      call('shell', { command: 'cat notes.txt' }, line(CONTROL));
      act();
      answer2([text2('Invented answer.')]);

      await run();

      const held = everything();
      expect([held.includes(line(CONTROL)), held.includes('Invented answer.'), held.includes(VALUE)]).toEqual([true, true, false]);
    });
  });
});
