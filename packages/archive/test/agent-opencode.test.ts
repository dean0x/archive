import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { settle } from '../../../tests/helpers/foreign-writer.js';
import { runGit } from '../../../tests/helpers/git.js';
import { eventsFileText } from '../../../tests/helpers/session-capture.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { coverNewAgents } from '../src/agents/decision.js';
import type { FormRow } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader, ListedSession } from '../src/agents/readers.js';
import { scanAgents } from '../src/agents/scan.js';
import type { ScanReport } from '../src/agents/scan.js';
import { AGENT_TABLE, sessionPlaces } from '../src/agents/table.js';
import type { AgentRow } from '../src/agents/table.js';
import { checkActiveProject } from '../src/project.js';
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

/** The columns of the 1.x tables that the reader uses, and some that it does not. */
const SESSIONS = `CREATE TABLE session (
  id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, version TEXT, revert TEXT,
  permission TEXT, time_created INTEGER, time_updated INTEGER);`;
const MESSAGES = 'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);';
const PARTS = `CREATE TABLE part (
  id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);`;
const EVENTS = 'CREATE TABLE event_sequence (aggregate_id text PRIMARY KEY NOT NULL, seq integer NOT NULL, owner_id text);';
const INDEXES = 'CREATE INDEX message_of ON message(session_id); CREATE INDEX part_of ON part(session_id);';
const COPIES = 'CREATE TABLE session_v2 (id TEXT PRIMARY KEY);';
const KV = 'CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT, time_updated INTEGER);';
const SCHEMA = `${SESSIONS}${MESSAGES}${PARTS}${EVENTS}`;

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

/** Run a change of the database as another program does: open, write, close. */
function change(write: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(file);
  try {
    write(db);
  } finally {
    db.close();
  }
  settle(file);
}

const create = (schema = SCHEMA): void => change(db => db.exec(`PRAGMA journal_mode = wal; ${schema}`));

type Value = string | number | null | Uint8Array;

function insert(db: DatabaseSync, table: string, row: Record<string, Value>): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...Object.values(row));
}

/** OpenCode raises the number of a session with each saved change. */
function bump(db: DatabaseSync, session: string): void {
  db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, 0) ON CONFLICT (aggregate_id) DO UPDATE SET seq = seq + 1')
    .run(session);
}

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
    expect(reader().watched?.([file])).toEqual([file, `${file}-wal`]);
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
    }]);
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
    ]);
    message('user', [text('Look at @a.ts'), synthetic('Called the Read tool'), synthetic('const a = 1;'), attached()]);
    message('user', [
      synthetic('Reading MCP resource: notes (notes://a)'), synthetic('The text of the resource.'), text('Read it.'),
    ]);

    expect(said(read().rows)).toEqual([
      'note|0|Hidden from the model.', 'note|0|Added by the program.', 'prompt|0|Look at @a.ts', 'dropped|0|encoded',
      'prompt|0|Read it.',
    ]);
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

  const run = async (): Promise<ScanReport> => unwrap(await scanAgents(p, {
    env: { HOME: homedir(), XDG_DATA_HOME: root }, runner: () => linearRunner, table: TABLE, now: () => (clock += 1_000),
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
});
