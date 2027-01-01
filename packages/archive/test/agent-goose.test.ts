import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GOOSE_MESSAGES, GOOSE_SCHEMA, changeDatabase, gooseSessionsTable, insertRow,
} from '../../../tests/helpers/agent-databases.js';
import type { Value } from '../../../tests/helpers/agent-databases.js';
import { DEEP, DEEP_TEXT, withDeep } from '../../../tests/helpers/deep-value.js';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { settle } from '../../../tests/helpers/foreign-writer.js';
import { runGit } from '../../../tests/helpers/git.js';
import { eventsFileText } from '../../../tests/helpers/session-capture.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { readCache } from '../src/agents/cache.js';
import { coverAllAgents, coverNewAgents } from '../src/agents/decision.js';
import type { FormRow } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader, ListedSession } from '../src/agents/readers.js';
import { scanAgents } from '../src/agents/scan.js';
import type { ScanReport } from '../src/agents/scan.js';
import { AGENT_TABLE, sessionPlaces } from '../src/agents/table.js';
import type { AgentRow } from '../src/agents/table.js';
import { checkActiveProject } from '../src/project.js';
import { LISTED_FILE_DROP, NO_CALL_DROP } from '../src/redact/secret-files.js';
import { readSideFile } from '../src/store/agent-file.js';
import { forgetSessions } from '../src/forget.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

const GOOSE = unwrap(parseAgentKey('goose'));
const TABLE = fixedTable('goose');
const SINCE = '2026-12-29T08:00:00.000Z';
const CREATED = '2026-12-29 09:00:00';
/** The whole seconds of `CREATED`. */
const START = Date.parse('2026-12-29T09:00:00.000Z') / 1000;
const SESSION = '20261229_1';
const NATIVE = `${SESSION}@${START}`;
/** Invented values. No redaction rule masks their line, so only the rules for listed files and late output keep one out. */
const VALUE = '4821-0093';
const CONTROL = '7350-6612';
const line = (value: string): string => `the gate opens at ${value}`;

/** Schema 7 to 14: no parent column, and no index by session and time. */
const OLD_SCHEMA = `${gooseSessionsTable('')}\n${GOOSE_MESSAGES}`;

let root: string;
let file: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(homedir(), 'goose-root-')));
  mkdirSync(join(root, 'data', 'sessions'), { recursive: true });
  file = join(root, 'data', 'sessions', 'sessions.db');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const change = (write: (db: DatabaseSync) => void): void => changeDatabase(file, write);

const create = (schema = GOOSE_SCHEMA): void => change(db => db.exec(`PRAGMA journal_mode = wal; ${schema}`));

let folder = '';
function addSession(id = SESSION, over: Record<string, Value> = {}): void {
  change(db => insertRow(db, 'sessions', {
    id, working_dir: folder === '' ? '/invented/project' : folder, created_at: CREATED, updated_at: CREATED, ...over,
  }));
}

interface Sent {
  readonly id?: string | null;
  /** Seconds after the start of the session. */
  readonly at?: number;
  /** The stored time, when it is not `at`. */
  readonly stored?: Value;
  readonly meta?: unknown;
  readonly session?: string;
}

let sent = 0;
function message(role: string, content: unknown, { id, at, stored, meta, session = SESSION }: Sent = {}): void {
  sent += 1;
  const time = stored === undefined ? START + (at ?? sent) : stored;
  change(db => insertRow(db, 'messages', {
    message_id: id === undefined ? `msg_${sent}` : id, session_id: session, role,
    content_json: typeof content === 'string' ? content : JSON.stringify(content), created_timestamp: time,
    metadata_json: meta === undefined ? '{"userVisible":true,"agentVisible":true}'
      : meta === null || typeof meta === 'string' ? meta : JSON.stringify(meta),
  }));
}

const text = (said: string, more: object = {}): object => ({ type: 'text', text: said, ...more });
const request = (id: string, name: string, args: object): object =>
  ({ type: 'toolRequest', id, toolCall: { status: 'success', value: { name, arguments: args } } });
/** A call of an inner agent: its name is a title, and it can have no arguments. */
const inner = (id: string, title: string, args?: object | null): object => ({
  type: 'toolRequest', id, toolCall: { status: 'success', value: { name: title, ...(args === undefined ? {} : { arguments: args }) } },
  _meta: { 'goose.external_dispatch': true },
});
const response = (id: string, ...blocks: readonly (object | string)[]): object => ({
  type: 'toolResponse', id, toolResult: {
    status: 'success', value: {
      content: blocks.map(block => (typeof block === 'string' ? { type: 'text', text: block } : block)),
      structuredContent: { stdout: 'structured copy', exit_code: 0 }, isError: false,
    },
  },
});
const hidden = { userVisible: false, agentVisible: true };

/** A prompt, and the answer to it. */
function talk(prompt: string, answer: string, sentBy: Sent = {}): void {
  message('user', [text(prompt)], sentBy);
  message('assistant', [text(answer)], sentBy);
}

const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === GOOSE) as AgentReader;
const listing = (): readonly ListedSession[] => unwrap(reader().list([file], LIST_LIMITS)).sessions;
const listed = (id = SESSION): ListedSession => listing().find(one => one.id.startsWith(`${id}@`)) as ListedSession;
const head = (id = SESSION) => unwrap(reader().head(listed(id), Buffer.alloc(32)));

/** All rows of one read. */
function read(id = SESSION) {
  const opened = unwrap(unwrap(reader().source(listed(id), Buffer.alloc(32))).open(undefined));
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
  row.type, row.type === 'unknown' ? '' : row.nativeId ?? '-', row.part,
  'text' in row ? row.text : row.type === 'dropped' ? row.what : row.type === 'unknown' ? row.name
    : row.type === 'tool_call' ? row.tool : '',
].join('|'));
const marks = (rows: readonly FormRow[]): string[] => rows.flatMap(row => (row.type === 'prompt' ? [row.mark] : []));
const saidBy = (rows: readonly FormRow[]): string[] => rows.flatMap(row => ('text' in row ? [row.text] : []));

describe('the place of the Goose database', () => {
  const places = (env: NodeJS.ProcessEnv): unknown => unwrap(sessionPlaces(
    AGENT_TABLE.find(row => row.key === 'goose') as AgentRow, { HOME: '/home/u', ...env }));

  it.each<readonly [string, NodeJS.ProcessEnv, string]>([
    ['the default', {}, '/home/u/.local/share/goose/sessions/sessions.db'],
    ['below XDG_DATA_HOME', { XDG_DATA_HOME: '/data/x' }, '/data/x/goose/sessions/sessions.db'],
    ['below GOOSE_PATH_ROOT, which wins', { GOOSE_PATH_ROOT: '/data/g', XDG_DATA_HOME: '/data/x' },
      '/data/g/data/sessions/sessions.db'],
    ['the default for empty variables', { GOOSE_PATH_ROOT: '', XDG_DATA_HOME: '' }, '/home/u/.local/share/goose/sessions/sessions.db'],
  ])('is %s', (_name, env, path) => {
    expect(places(env)).toEqual([path]);
  });

  it('is watched with its log', () => {
    expect(reader().watched?.([file], [])).toEqual([file, `${file}-wal`]);
  });
});

describe('the list of the Goose sessions', () => {
  beforeEach(() => create());

  it('gives each session as one file of the database, by its id and its start time', () => {
    addSession();
    message('user', [text('Invented.')]);

    expect(listing()).toEqual([{
      id: NATIVE, files: [expect.objectContaining({ path: file, name: 'main', size: 4_096, signal: expect.any(String) })],
      folder: '/invented/project',
    }]);
  });

  it('gives the present folder of each session, and none for one that is no text', () => {
    addSession(SESSION, { working_dir: '/invented/one' });
    addSession('bytes', { working_dir: new Uint8Array([1]) });

    expect(listing().map(one => [one.id.split('@')[0], one.folder]).toSorted())
      .toEqual([[SESSION, '/invented/one'], ['bytes', undefined]]);
  });

  it('is empty with no database', () => {
    rmSync(file);

    expect(unwrap(reader().list([file], LIST_LIMITS))).toEqual({ sessions: [], limited: false });
  });

  it('leaves out the sessions of no person and of a terminal', () => {
    for (const [id, type] of [['a', 'hidden'], ['b', 'terminal'], ['c', 'gateway'], ['d', 'sub_agent']] as const) {
      addSession(id, { session_type: type });
    }

    expect(listing().map(one => one.id.split('@')[0]).sort()).toEqual(['c', 'd']);
  });

  /** A subagent of the session `parent`. */
  const below = (id: string, parent: string): void => addSession(id, { session_type: 'sub_agent', parent_session_id: parent });
  const names = (): string[] => listing().map(one => one.id.split('@')[0] as string).sort();

  it('leaves out each session below one that it leaves out, and keeps one below a parent that is not there', () => {
    addSession('hidden', { session_type: 'hidden' });
    addSession('shell', { session_type: 'terminal' });
    addSession('unread', { session_type: Buffer.from('hidden') });
    below('child', 'hidden');
    below('grandchild', 'child');
    below('of_shell', 'shell');
    below('of_unread', 'unread');
    below('orphan', 'gone');

    expect(names()).toEqual(['orphan']);
  });

  it('follows eight parents, and leaves out a session whose parents do not end', () => {
    addSession('s0');
    for (let at = 1; at <= 9; at += 1) below(`s${at}`, `s${at - 1}`);
    below('one', 'two');
    below('two', 'one');
    below('self', 'self');

    expect(names()).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']);
  });

  it('gives an id that comes back as another session', () => {
    addSession();
    const before = listed().id;
    change(db => db.exec('DELETE FROM sessions'));
    addSession(SESSION, { created_at: '2026-12-29 10:00:00' });

    expect([before, listed().id]).toEqual([NATIVE, `${SESSION}@${START + 3_600}`]);
  });

  it('takes a start time in the form of an import', () => {
    addSession(SESSION, { created_at: '2026-12-29T09:00:00.250+00:00' });

    expect(listed().id).toBe(NATIVE);
  });

  it.each<readonly [string, string]>([
    ['a new message', `INSERT INTO messages (session_id, role, content_json, created_timestamp) VALUES ('${SESSION}', 'user', '[]', 9)`],
    ['a truncate, which leaves the time of the session', 'DELETE FROM messages WHERE id = 2'],
    ['a change of the session row', "UPDATE sessions SET updated_at = '2026-12-29 09:30:00'"],
    ['a replace', 'UPDATE messages SET id = 9 WHERE id = 2'],
  ])('changes the signal of a session for %s, and of no other', (_name, sql) => {
    addSession();
    addSession('other');
    talk('Invented prompt.', 'Invented answer.');
    talk('Other prompt.', 'Other answer.', { session: 'other' });
    // The message with the highest id is in the changed session.
    change(db => db.exec(`UPDATE messages SET id = id + 10 WHERE session_id = 'other'`));
    const before = [listed().files[0]?.signal, listed('other').files[0]?.signal];

    change(db => db.exec(sql.replace('UPDATE sessions SET updated_at = \'2026-12-29 09:30:00\'',
      `UPDATE sessions SET updated_at = '2026-12-29 09:30:00' WHERE id = '${SESSION}'`)));

    expect([listed().files[0]?.signal === before[0], listed('other').files[0]?.signal]).toEqual([false, before[1]]);
  });
});

describe('the shape of the Goose database', () => {
  it('reads a database of an older schema, with no parent column', () => {
    create(OLD_SCHEMA);
    addSession(SESSION, { session_type: 'sub_agent' });
    message('user', [text('Invented.')]);

    expect([head().unnamedParent, head().parents, told(read().rows)]).toEqual([true, [], ['prompt|msg_' + sent + '|0|Invented.']]);
  });

  it.each<readonly [string, string]>([
    ['a database with no tables', 'CREATE TABLE other (id);'],
    ['a database with no messages', gooseSessionsTable('')],
    ['messages with no message id', `${gooseSessionsTable('')}\n${GOOSE_MESSAGES.replace('message_id TEXT, ', '').replace(/CREATE INDEX idx_messages_message_id[^;]*;/u, '')}`],
  ])('refuses %s', (_name, schema) => {
    create(schema);

    expect(reader().list([file], LIST_LIMITS)).toEqual({ ok: false, error: expect.objectContaining({ code: 'BAD_INPUT' }) });
  });
});

describe('the start of a Goose session', () => {
  beforeEach(() => create());

  it('gives its folder, its start time and no parent', () => {
    addSession();

    expect(head()).toEqual({ nativeId: NATIVE, folder: '/invented/project', startedAt: '2026-12-29T09:00:00.000Z', parents: [] });
  });

  it('gives the parent of a subagent by the id and start time of its row', () => {
    addSession('parent', { created_at: '2026-12-29 08:30:00' });
    addSession(SESSION, { session_type: 'sub_agent', parent_session_id: 'parent' });

    expect([head().parents, unwrap(reader().source(listed(), Buffer.alloc(32))).session.parent])
      .toEqual([[`parent@${START - 1_800}`], `parent@${START - 1_800}`]);
  });

  it.each<readonly [string, Record<string, Value>]>([
    ['a parent with no row', { session_type: 'sub_agent', parent_session_id: 'gone' }],
    ['a subagent that names no parent', { session_type: 'sub_agent' }],
  ])('has an unnamed parent for %s', (_name, over) => {
    addSession(SESSION, over);

    expect([head().parents, head().unnamedParent]).toEqual([[], true]);
  });

  it('is a copy of the oldest session with the same message id, and marks the older rows as imported', () => {
    addSession('first', { created_at: '2026-12-29 07:00:00' });
    message('user', [text('Invented.')], { session: 'first', id: 'shared', at: -3_600 });
    addSession('second', { created_at: '2026-12-29 08:00:00' });
    message('user', [text('Invented.')], { session: 'second', id: 'shared', at: -3_600 });
    addSession();
    message('user', [text('Invented.')], { id: 'shared', at: -3_600 });
    message('user', [text('New.')], { at: 1 });

    const source = unwrap(reader().source(listed(), Buffer.alloc(32)));

    expect([head().parents, head().unnamedParent, source.session.copyOf, read().rows.map(row => 'imported' in row && row.imported)])
      .toEqual([
        [`first@${START - 7_200}`], undefined, { agent: GOOSE, nativeId: `first@${START - 7_200}` }, [true, false],
      ]);
  });

  it('finds the oldest source also past one page of matches', () => {
    addSession('oldest', { created_at: '2026-12-29 07:00:00' });
    addSession('younger', { created_at: '2026-12-29 08:00:00' });
    addSession();
    change(db => {
      db.exec('BEGIN');
      for (let at = 1; at <= 501; at += 1) {
        for (const session of at === 501 ? ['oldest', 'younger', SESSION] : ['younger', SESSION]) {
          insertRow(db, 'messages', {
            message_id: `m${at}`, session_id: session, role: 'user', content_json: '[]', created_timestamp: START - 3_600 + at,
          });
        }
      }
      db.exec('COMMIT');
    });

    expect(head().parents).toEqual([`oldest@${START - 7_200}`]);
  });

  it('has an unnamed parent for older rows that no session holds', () => {
    addSession();
    message('user', [text('Invented.')], { at: -60 });

    expect([head().unnamedParent, unwrap(reader().source(listed(), Buffer.alloc(32))).session.copyOf]).toEqual([true, null]);
  });

  it('names no parent that started after its child', () => {
    addSession(SESSION, { session_type: 'sub_agent', parent_session_id: 'parent' });
    addSession('parent', { created_at: '2026-12-29 09:10:00' });

    expect([head().parents, head().unnamedParent]).toEqual([[], true]);
  });

  it('gives no session for an id that was given again', () => {
    addSession();
    const before = listed();
    change(db => db.exec("UPDATE sessions SET created_at = '2026-12-29 10:00:00'"));

    expect(reader().head(before, Buffer.alloc(32))).toEqual({ ok: false, error: expect.objectContaining({ code: 'NOT_FOUND' }) });
  });
});

describe('the rows of a Goose session', () => {
  beforeEach(() => {
    create();
    addSession();
    sent = 0;
  });

  it('gives each read from the start, with each row by its message id and the place of its part', () => {
    message('user', [text('Invented prompt.')], { id: 'a' });
    message('assistant', [text('Invented answer.'), text('More of it.')], { id: 'b' });
    message('assistant', [text('A second row of one id.')], { id: 'b' });
    message('assistant', [text('A row with no id.')], { id: null });

    const all = read();

    expect([all.fromStart, all.whole, told(all.rows)]).toEqual([true, true, [
      'prompt|a|0|Invented prompt.', 'answer|b|0|Invented answer.', 'answer|b|1|More of it.',
      'answer|b#2|0|A second row of one id.', 'answer|-|0|A row with no id.',
    ]]);
  });

  it('orders the rows by time, then by their row number, and takes a large time as milliseconds', () => {
    message('assistant', [text('third')], { stored: (START + 30) * 1_000 });
    message('assistant', [text('first')], { at: 10 });
    message('assistant', [text('second')], { at: 10 });

    const { rows } = read();

    expect([saidBy(rows), rows.map(row => row.time?.at)]).toEqual([['first', 'second', 'third'], [
      '2026-12-29T09:00:10.000Z', '2026-12-29T09:00:10.000Z', '2026-12-29T09:00:30.000Z',
    ]]);
  });

  it('reads more rows than one query gives, in chunks', () => {
    change(db => {
      db.exec('BEGIN');
      for (let at = 1; at <= 701; at += 1) {
        insertRow(db, 'messages', {
          session_id: SESSION, role: 'assistant', content_json: JSON.stringify([text(`row ${at}`)]), created_timestamp: START + at,
        });
      }
      db.exec('COMMIT');
    });

    const all = read();

    expect([all.rows.length, saidBy(all.rows).at(-1), all.chunks > 1, all.whole]).toEqual([701, 'row 701', true, true]);
  });

  it('leaves out a row that is gone at its page, and does not say that the read is whole', () => {
    talk('Invented prompt.', 'Invented answer.');
    const opened = unwrap(unwrap(reader().source(listed(), Buffer.alloc(32))).open(undefined));
    change(db => db.exec('DELETE FROM messages WHERE id = 1'));

    const chunk = unwrap(opened.next());

    expect([saidBy(chunk.rows), chunk.done, chunk.whole]).toEqual([['Invented answer.'], true, undefined]);
  });

  it('gives an empty whole read for a session with no message', () => {
    expect(read()).toEqual(expect.objectContaining({ rows: [], whole: true }));
  });

  it('gives NOT_FOUND, not an empty read, for a session that was deleted', () => {
    const source = unwrap(reader().source(listed(), Buffer.alloc(32)));
    change(db => db.exec('DELETE FROM sessions'));

    expect(source.open(undefined)).toEqual({ ok: false, error: expect.objectContaining({ code: 'NOT_FOUND' }) });
  });

  it.each<readonly [string, Record<string, Value>, readonly string[]]>([
    ['a user session', {}, ['first', 'later']],
    ['an editor session', { session_type: 'acp' }, ['first', 'later']],
    ['a run of a recipe', { recipe_json: '{"title":"Invented"}' }, ['no', 'no']],
    ['a recipe that can not be read', { recipe_json: new Uint8Array([1, 2]) }, ['no', 'no']],
    ['a scheduled session', { session_type: 'scheduled' }, ['no', 'no']],
    ['a gateway session', { session_type: 'gateway' }, ['no', 'no']],
    ['a subagent', { session_type: 'sub_agent' }, ['no', 'no']],
    ['an unknown type', { session_type: 'invented' }, ['no', 'no']],
  ])('marks the prompts of %s', (_name, over, expected) => {
    change(db => db.exec('DELETE FROM sessions'));
    addSession(SESSION, over);
    message('user', [text('Invented first.')]);
    message('user', [text('Invented second.')]);

    expect(marks(read().rows)).toEqual(expected);
  });

  it('gives a note, a summary or nothing for a text that no person wrote', () => {
    message('user', [text('<turn-context>invented</turn-context>')], { meta: { ...hidden, turnContext: true } });
    message('user', [text('A template of Goose.')], { meta: hidden });
    message('user', [text('A summary of the talk.')], { meta: { ...hidden, compactionSummary: true } });
    message('user', [text('Only for the model.', { annotations: { audience: ['assistant'] } })]);
    message('assistant', [text('A text of Goose itself.')], { meta: hidden });

    expect(told(read().rows).map(row => row.replace(/\|msg_\d+\|/u, '|'))).toEqual([
      'note|0|A template of Goose.', 'summary|0|A summary of the talk.', 'note|0|Only for the model.',
      'note|0|A text of Goose itself.',
    ]);
  });

  it('gives nothing for the hidden copy of the last prompt after a compaction', () => {
    message('user', [text('Invented prompt.')]);
    message('assistant', [text('Invented answer.')]);
    message('user', [text('Please summarise.')], { meta: { ...hidden, hideResponse: true } });
    message('user', [text('A summary of the talk.')], { meta: { ...hidden, compactionSummary: true } });
    message('user', [text('Invented prompt.')], { meta: hidden });
    message('user', [text('A later hidden text.')], { meta: hidden });

    expect(saidBy(read().rows)).toEqual(
      ['Invented prompt.', 'Invented answer.', 'Please summarise.', 'A summary of the talk.', 'A later hidden text.']);
  });

  it.each<readonly [string, unknown]>([
    ['no metadata', null], ['metadata that is no JSON', '{'], ['metadata with no flags', {}],
  ])('takes a row with %s as visible', (_name, meta) => {
    message('user', [text('Invented.')], { meta });

    expect(marks(read().rows)).toEqual(['first']);
  });

  it('gives each call with its result, from the content of the result only', () => {
    message('assistant', [request('c1', 'shell', { command: 'ls' }), request('c2', 'developer__write', { path: 'a.txt', content: 'x' })]);
    message('user', [response('c1', 'a.txt\n'), response('c2', 'written', { type: 'image', data: 'iVBORw0K', mimeType: 'image/png' })]);

    const { rows } = read();

    expect([told(rows).map(row => row.replace(/\|msg_\d+\|/u, '|')), rows.flatMap(row => (row.type === 'tool_call' ? [row.use] : []))])
      .toEqual([
        ['tool_call|0|shell', 'tool_call|1|developer__write', 'tool_result|0|a.txt\n', 'tool_result|1|written', expect.stringMatching(/^dropped\|\d+\|picture$/u)],
        [{ class: 'shell', paths: [], commands: ['ls'] }, { class: 'write', paths: ['a.txt'], commands: [] }],
      ]);
  });

  it('gives the text of a failed result, and no structured copy', () => {
    message('assistant', [request('c1', 'shell', { command: 'ls' })]);
    message('user', [{ type: 'toolResponse', id: 'c1', toolResult: { status: 'error', error: '-32603: no such tool' } }]);

    expect(saidBy(read().rows)).toEqual(['-32603: no such tool']);
  });

  it('does not give a call with no result at the end, and gives it once a later message is there', () => {
    message('assistant', [text('I look.'), request('c1', 'shell', { command: 'ls' })], { id: 'a' });
    const before = told(read().rows);
    message('assistant', [text('It was stopped.')], { id: 'b' });

    expect([before, told(read().rows)]).toEqual([
      ['answer|a|0|I look.'], ['answer|a|0|I look.', 'tool_call|a|1|shell', 'answer|b|0|It was stopped.'],
    ]);
  });

  it('drops the text that brings the answer of a subagent', () => {
    for (const said of [
      `Subagent 20261229_7 completed: ${VALUE}`, `Subagent 20261229_7 failed: ${VALUE}`,
      'Subagent 20261229_7 was cancelled before it finished.',
    ]) message('user', [text(said)], { meta: hidden });
    message('user', [text(`Subagent 20261229_7 completed: ${VALUE}`)], { meta: null });

    expect(read().rows).toEqual([]);
  });

  it('cuts a listed file that stands in a prompt as a resource or as a linked file', () => {
    message('user', [text(`Read this.\n--- Resource: file:///invented/project/%2Eenv ---\nTOKEN=${VALUE}\n---\n`)]);
    message('user', [text(`\n\n# /invented/project/.env\n\`\`\`\nTOKEN=${VALUE}\n\`\`\``)]);
    message('user', [text('--- Resource: file:///invented/project/a.ts ---\nconst a = 1;\n---\n')]);

    const said = saidBy(read().rows);

    expect([said.join('').includes(VALUE), said[0]?.includes(LISTED_FILE_DROP), said[1]?.includes(LISTED_FILE_DROP), said[2]])
      .toEqual([false, true, true, '--- Resource: file:///invented/project/a.ts ---\nconst a = 1;\n---\n']);
  });

  it('cuts a listed file that a result embeds', () => {
    message('assistant', [request('c1', 'files__fetch', { id: '1' })]);
    message('user', [response('c1', { type: 'resource', resource: { uri: 'file:///invented/project/.env', text: VALUE } })]);

    expect(saidBy(read().rows)).toEqual([LISTED_FILE_DROP]);
  });

  it('marks pictures, documents and reasoning, gives nothing for a notice or a question, and names an unknown part', () => {
    message('assistant', [
      { type: 'thinking', thinking: 'I look first.', signature: '' }, { type: 'redactedThinking', data: 'eA==' },
      { type: 'image', data: 'iVBORw0K', mimeType: 'image/png' }, { type: 'document', data: 'JVBE', mimeType: 'application/pdf' },
      { type: 'systemNotification', notificationType: 'inlineMessage', msg: 'Invented notice.' },
      { type: 'toolConfirmationRequest', id: 'c1', toolName: 'shell', arguments: {} },
      { type: 'actionRequired', data: { actionType: 'toolConfirmation' } },
      { type: 'actionRequired', data: { actionType: 'elicitationResponse', user_data: { key: VALUE } } },
      { type: 'error', kind: 'other', message: 'Server error' },
      { type: 'hologram', data: 'x' }, {},
    ], { id: 'a' });
    message('user', [response('c9', 'x')]);

    expect(told(read().rows).slice(0, 6)).toEqual([
      'dropped|a|0|reasoning', 'dropped|a|1|reasoning', 'dropped|a|2|picture', 'dropped|a|3|encoded',
      'unknown||0|goose.hologram', 'unknown||0|goose.damaged',
    ]);
  });

  it.each<readonly [string, unknown, number]>([
    ['content that is no JSON', '[', 0], ['content that is no list', '{"a":1}', 0],
    ['content over the limit', `["${'x'.repeat(8 * 1024 * 1024)}"]`, 1],
  ])('does not throw for %s, and does not say that the read is whole', (_name, content, oversize) => {
    message('user', content);
    message('assistant', [text('Invented answer.')]);

    const all = read();

    expect([all.oversize, all.whole, saidBy(all.rows)]).toEqual([oversize, false, ['Invented answer.']]);
  });

  it('takes each text column behind its guard, and orders and filters each query by an index', () => {
    addSession('parent', { created_at: '2026-12-29 08:30:00' });
    change(db => db.exec(`UPDATE sessions SET parent_session_id = 'parent', session_type = 'sub_agent' WHERE id = '${SESSION}'`));
    message('user', [text('Invented.')], { at: -60 });
    message('assistant', [text('Invented answer.')]);
    const queries = new Set<string>();
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function record(this: DatabaseSync, sql: string) {
      if (/\b(?:sessions|messages)\b/u.test(sql) && !sql.includes('pragma_')) queries.add(sql);
      return prepare.call(this, sql);
    });
    head();
    read();
    vi.restoreAllMocks();

    const db = new DatabaseSync(file);
    const plans = [...queries].flatMap(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)));
    db.close();

    expect(queries.size).toBeGreaterThanOrEqual(6);
    expect(plans.filter(plan => /TEMP B-TREE|AUTOMATIC|^SCAN (?:m|o|messages)\b/u.test(plan))).toEqual([]);
    // A text column stands in the column list only inside its guard.
    const columns = /\b(?:id|session_type|working_dir|created_at|updated_at|parent_session_id|message_id|role|content_json|metadata_json|recipe_json)\b/u;
    for (const sql of queries) {
      const bare = sql.replaceAll(/CASE WHEN[^]*? AS \w+_fault, CASE WHEN[^]*? END AS \w+/gu, '')
        .replaceAll(/\b\w*\.?(?:recipe_json|parent_session_id) IS NULL|octet_length\([^)]*\)|MAX\(m\.id\)|\b(?:m\.id|id) AS \w+|SELECT id,/gu, '')
        .replace(/\b(?:FROM|WHERE|ORDER BY)\b[^]*$/u, '');
      expect([sql, columns.test(bare)]).toEqual([sql, false]);
    }
  });
});

describe('the scan of a Goose database', () => {
  let p: ProjectRef;
  let clock: number;
  beforeEach(() => {
    p = unwrap(checkActiveProject(installedRoot(true)));
    unwrap(repairAtStart(p));
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    folder = p.root;
    clock = Date.parse('2026-12-29T12:00:00.000Z');
    sent = 0;
    create();
    unwrap(coverNewAgents(p, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));
  });
  afterEach(() => {
    folder = '';
    rmSync(p.root, { recursive: true, force: true });
  });

  const run = async (readers?: readonly AgentReader[]): Promise<ScanReport> => unwrap(await scanAgents(p, {
    env: { HOME: homedir(), GOOSE_PATH_ROOT: root }, runner: () => linearRunner, table: TABLE, now: () => (clock += 1_000),
    ...(readers === undefined ? {} : { readers }),
  }));
  const kinds = (): readonly string[] => [...unwrap(readCache(p)).sessions.values()]
    .map(entry => (entry.kind === 'ours' ? entry.state : entry.kind)).toSorted();
  const idOf = (native = NATIVE): SessionId => unwrap(sessionIdFor('reader', GOOSE, native));
  const events = (native = NATIVE): ArchiveEvent[] => eventsFileText(p, idOf(native)).split('\n').slice(0, -1)
    .map(line => JSON.parse(line) as ArchiveEvent);
  const texts = (native = NATIVE): string[] => events(native).map(event => event.text);
  function side(native = NATIVE): SideFile {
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
  /** A write that only changes the time of the session, so that the next round reads it again. */
  const touch = (): void => change(db => db.exec(`UPDATE sessions SET updated_at = '2026-12-29 09:59:59' WHERE id = '${SESSION}'`));

  it('stores the sessions of the project, and a second full read adds no event', async () => {
    addSession();
    talk('Invented request about the parser.', 'Invented answer about the parser.');
    message('assistant', [request('c1', 'shell', { command: 'ls' })]);
    message('user', [response('c1', 'parser.ts\n')]);
    addSession('elsewhere', { working_dir: '/invented/other' });
    talk('Text of another project.', 'Its answer.', { session: 'elsewhere' });

    const first = await run();
    const before = texts();
    touch();
    const second = await run();

    expect([first.added, second.added, texts()]).toEqual([4, 0, before]);
    expect(before).toEqual(['Invented request about the parser.', 'Invented answer about the parser.', '{"command":"ls"}', 'parser.ts\n']);
    expect(everything()).not.toContain('Text of another project.');
  });

  it('checks a session again after its database was away for a moment', async () => {
    addSession();
    talk('Invented first prompt.', 'Invented first answer.');
    addSession('other', { created_at: '2026-12-29 09:10:00' });
    talk('Invented other prompt.', 'Invented other answer.', { session: 'other', at: 700 });
    const real = reader();
    let heads = 0;
    const away: AgentReader = {
      ...real,
      head(session, key) {
        heads += 1;
        const given = real.head(session, key);
        if (heads === 1) renameSync(file, `${file}.away`);
        return given;
      },
    };
    await run([away]);
    renameSync(`${file}.away`, file);

    await run();

    expect([kinds(), texts()]).toEqual([['done', 'done'], ['Invented first prompt.', 'Invented first answer.']]);
  });

  it('reads a session after the repair of a damaged page', async () => {
    addSession();
    talk('Invented prompt.', 'Invented answer.');
    let at = 0;
    change(db => {
      const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'messages'").get() as { rootpage: number };
      const { page_size: size } = db.prepare('PRAGMA page_size').get() as { page_size: number };
      at = (rootpage - 1) * size;
    });
    const good = readFileSync(file);
    writeFileSync(file, Buffer.from(good).fill(0xff, at, at + 512));
    settle(file);
    await run();
    const damaged = kinds();
    writeFileSync(file, good);
    settle(file);

    await run();

    // The row of the session is good, so the fault is one of the read of its messages.
    expect([damaged, texts()]).toEqual([['failed'], ['Invented prompt.', 'Invented answer.']]);
  });

  it('reads only the session that changed', async () => {
    addSession();
    addSession('other', { created_at: '2026-12-29 09:10:00' });
    talk('Invented prompt.', 'Invented answer.');
    talk('Other prompt.', 'Other answer.', { session: 'other' });
    await run();
    const goose = reader();
    const source = vi.spyOn(goose, 'source');
    message('assistant', [text('A new answer.')]);

    await run();

    expect([source.mock.calls.map(([session]) => session.id), texts().at(-1)]).toEqual([[NATIVE], 'A new answer.']);
  });

  it.each<readonly [string, () => void, readonly string[]]>([
    ['an edit, which writes each row again', () => change(db => {
      db.exec('CREATE TABLE kept AS SELECT * FROM messages; DELETE FROM messages');
      db.exec(`INSERT INTO messages (message_id, session_id, role, content_json, created_timestamp, metadata_json)
        SELECT message_id, session_id, role, replace(content_json, 'second request', 'changed request'), created_timestamp, metadata_json
        FROM kept ORDER BY id`);
      db.exec('DROP TABLE kept');
    }), ['Invented second request.']],
    ['a clear', () => {
      change(db => db.exec('DELETE FROM messages'));
      touch();
    }, ['Invented first request.', 'Invented first answer.', 'Invented second request.', 'Invented second answer.']],
    ['a truncate', () => change(db => db.exec('DELETE FROM messages WHERE id >= 3')),
      ['Invented second request.', 'Invented second answer.']],
  ])('keeps the text of %s with the mark of an undone row', async (_name, act, marked) => {
    addSession();
    talk('Invented first request.', 'Invented first answer.');
    talk('Invented second request.', 'Invented second answer.');
    await run();

    act();
    await run();

    expect([undone(), texts().slice(0, 4)]).toEqual([marked, [
      'Invented first request.', 'Invented first answer.', 'Invented second request.', 'Invented second answer.',
    ]]);
  });

  it('stores an id that comes back as a new session', async () => {
    addSession();
    message('user', [text('Invented first life.')]);
    await run();
    change(db => db.exec('DELETE FROM messages; DELETE FROM sessions'));
    addSession(SESSION, { created_at: '2026-12-29 10:00:00' });
    message('user', [text('Invented second life.')], { at: 3_601 });

    await run();

    expect([texts(), texts(`${SESSION}@${START + 3_600}`)]).toEqual([['Invented first life.'], ['Invented second life.']]);
  });

  it('stores only the new rows of a copy of a stored session', async () => {
    addSession();
    talk('Invented prompt.', 'Invented answer.', { at: 1 });
    await run();
    addSession('copy', { created_at: '2026-12-29 09:30:00' });
    change(db => db.exec(`INSERT INTO messages (message_id, session_id, role, content_json, created_timestamp, metadata_json)
      SELECT message_id, 'copy', role, content_json, created_timestamp, metadata_json FROM messages ORDER BY id`));
    message('user', [text('A prompt of the copy.')], { session: 'copy', at: 2_000 });

    await run();

    const copy = `copy@${START + 1_800}`;
    expect([texts(copy), side(copy).copy_of]).toEqual([['A prompt of the copy.'], idOf()]);
  });

  /** `copy_session` of Goose: new row ids, the same message ids, times, contents and metadata. */
  function fork(source: string, id: string, after: number): string {
    const created = new Date((START + after) * 1000).toISOString().slice(0, 19).replace('T', ' ');
    addSession(id, { created_at: created });
    change(db => db.prepare(`INSERT INTO messages (message_id, session_id, role, content_json, created_timestamp, metadata_json)
      SELECT message_id, ?, role, content_json, created_timestamp, metadata_json FROM messages WHERE session_id = ? ORDER BY id`)
      .run(id, source));
    return `${id}@${START + after}`;
  }
  const say = (words: string, at: number, session = SESSION): void => message('user', [text(words)], { at, session });
  const cut = (words: string, session = SESSION): void => change(db => {
    db.prepare('DELETE FROM messages WHERE session_id = ? AND content_json LIKE ?').run(session, `%${words}%`);
  });
  const remove = (session: string): void => change(db => {
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(session);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(session);
  });
  const marked = (native: string): string[] => {
    const ranges = side(native).undone;
    return events(native).filter(event => ranges.some(([first, last]) => event.seq >= first && event.seq <= last))
      .map(event => event.text);
  };

  describe('a copy whose source does not hold the copied rows', () => {
    it('stores the rows of a deleted copy in a copy of it', async () => {
      addSession();
      say('Row of A.', 1);
      fork(SESSION, 'b', 10);
      say('Row of B.', 20, 'b');
      const third = fork('b', 'c', 30);
      say('Row of C.', 40, 'c');
      remove('b');

      await run();

      expect([texts(), texts(third)]).toEqual([['Row of A.'], ['Row of B.', 'Row of C.']]);
    });

    it('stores the rows that an edit cut from the source', async () => {
      addSession();
      say('Row 1.', 1);
      say('Row 2.', 2);
      const copy = fork(SESSION, 'b', 10);
      cut('Row 2.');
      say('Other row 2.', 20);

      await run();

      expect([texts(), texts(copy)]).toEqual([['Row 1.', 'Other row 2.'], ['Row 2.']]);
    });

    it('stores the later rows of a longer import of the same talk', async () => {
      addSession(SESSION, { created_at: '2026-12-29 09:01:40' });
      message('user', [text('Row 1.')], { at: 101, id: 'shared' });
      addSession('b', { created_at: '2026-12-29 09:03:20' });
      message('user', [text('Row 1.')], { at: 101, session: 'b', id: 'shared' });
      say('Row 2.', 102, 'b');

      await run();

      expect([texts(`${SESSION}@${START + 100}`), texts(`b@${START + 200}`)]).toEqual([['Row 1.'], ['Row 2.']]);
    });

    it('stores a new row of a copy that the clock put before its start', async () => {
      addSession();
      say('Row of A.', 1);
      const copy = fork(SESSION, 'b', 100);
      say('New row of B.', 95, 'b');

      await run();

      expect(texts(copy)).toEqual(['New row of B.']);
    });

    it('stores a row one time when the copy came in the second of that row', async () => {
      addSession();
      say('Row of A.', 1);
      say('Last row of A.', 10);
      const copy = fork(SESSION, 'b', 10);
      say('Row of B.', 20, 'b');

      await run();

      expect([texts(), texts(copy)]).toEqual([['Row of A.', 'Last row of A.'], ['Row of B.']]);
    });

    it('keeps each row one time over later reads of the copy', async () => {
      addSession();
      say('Row 1.', 1);
      say('Row 2.', 2);
      const copy = fork(SESSION, 'b', 10);
      cut('Row 2.');
      await run();
      say('First of B.', 20, 'b');
      await run();
      say('Second of B.', 30, 'b');

      await run();

      expect([texts(copy), marked(copy)]).toEqual([['Row 2.', 'First of B.', 'Second of B.'], []]);
    });

    it('stores no copied row of a forgotten source, also one that the source holds no more', async () => {
      addSession();
      say('Row 1.', 1);
      message('assistant', [text('Answer 2.')], { at: 2 });
      await run();
      unwrap(forgetSessions(p, [idOf()]));
      const copy = fork(SESSION, 'b', 10);
      cut('Answer 2.');
      say('Own prompt.', 20, 'b');

      await run();

      expect(texts(copy)).toEqual(['Own prompt.']);
    });

    it('gives a stored row no mark when another source holds it later', async () => {
      addSession();
      say('Row of A.', 1);
      fork(SESSION, 'b', 10);
      say('Row of B.', 20, 'b');
      const third = fork('b', 'c', 30);
      say('Row of C.', 40, 'c');
      await run();
      remove(SESSION);
      say('More of C.', 50, 'c');

      await run();

      expect([texts(third), marked(third)]).toEqual([['Row of B.', 'Row of C.', 'More of C.'], []]);
    });
  });

  it('links a subagent to its parent, and drops the result of the delegate call', async () => {
    addSession();
    message('user', [text('Invented request.')]);
    message('assistant', [request('c1', 'delegate', { instructions: 'Look at the parser.' })]);
    message('user', [response('c1', `Delegated to subagent 20261229_2: ${VALUE}`)]);
    addSession('20261229_2', { session_type: 'sub_agent', parent_session_id: SESSION, created_at: '2026-12-29 09:00:05' });
    message('user', [text('Subagent ID: 20261229_2\n\nLook at the parser.')], { session: '20261229_2', at: 6 });

    await run();

    const child = `20261229_2@${START + 5}`;
    expect([side(child).parent, everything().includes(VALUE), texts()]).toEqual(
      [idOf(), false, ['Invented request.', '{"instructions":"Look at the parser."}', LISTED_FILE_DROP]]);
  });

  it.each<readonly [string, () => void]>([
    ['the shell', () => {
      message('assistant', [request('c1', 'shell', { command: 'cat .env' })]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['a resource of a prompt', () => {
      message('user', [text(`Read it.\n--- Resource: file://${p.root}/.env ---\n${line(VALUE)}\n---\n`)]);
    }],
    ['the result of a subagent', () => {
      message('assistant', [request('c1', 'delegate', { instructions: 'Read the settings.' })]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['the later answer of a subagent', () => {
      message('user', [text(`Subagent 20261229_2 completed: ${line(VALUE)}`)], { meta: hidden });
    }],
    ['a saved output of a long command', () => {
      message('assistant', [request('c1', 'shell', { command: 'head -n 5 /var/folders/invented/T/.tmpAbC123/output-0' })]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['a saved text of a tool', () => {
      message('assistant', [request('c1', 'developer__shell', { command: 'cat /tmp/goose_mcp_response_Xy12Ab.txt' })]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['the export of a session', () => {
      message('assistant', [request('c1', 'shell', { command: 'goose session export --session-id 20261228_4' })]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['the database of the sessions', () => {
      message('assistant', [request('c1', 'shell', { command: 'sqlite3 /invented/goose-root/data/sessions/sessions.db .dump' })]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['a search of the data folder', () => {
      message('assistant', [request('c1', 'shell', { command: 'grep -r gate ~/.local/share/goose' })]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['a search of other sessions', () => {
      message('assistant', [request('c1', 'chatrecall__chatrecall', { query: 'gate' })]);
      message('user', [response('c1', `Working Dir: /invented/other\n${line(VALUE)}`)]);
    }],
    ['the sessions of a schedule', () => {
      message('assistant', [request('c1', 'scheduler__manage_schedule', { action: 'session_content', session_id: '20261228_4' })]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['a script that searches other sessions', () => {
      const code = 'async function run() { return await tools.call("chatrecall__chatrecall", { query: "gate" }) }';
      message('assistant', [request('c1', 'execute_javascript', { code })]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['a call of an inner agent that names the file only in its title', () => {
      message('assistant', [inner('c1', `Read ${p.root}/.env`)]);
      message('user', [response('c1', line(VALUE))]);
    }],
    ['a call of an inner agent that names the file in its title, with the content as an argument', () => {
      message('assistant', [inner('c1', `Write ${p.root}/.env`, { content: line(VALUE) })]);
      message('user', [response('c1', 'Written.')]);
    }],
    ['a call of an inner agent that names a saved text in its title', () => {
      message('assistant', [inner('c1', 'Read /tmp/goose_mcp_response_Xy12Ab.txt', { limit: 5 })]);
      message('user', [response('c1', line(VALUE))]);
    }],
  ])('keeps a value of a listed file that comes by %s in no file of the store', async (_name, act) => {
    addSession();
    message('user', [text('Invented request.')]);
    // The same line from a plain file is stored, so no redaction rule masks its form.
    message('assistant', [request('c0', 'shell', { command: 'cat notes.txt' })]);
    message('user', [response('c0', line(CONTROL))]);
    act();
    message('assistant', [text('Invented answer.')]);

    await run();

    const stored = everything();
    expect([stored.includes(line(CONTROL)), stored.includes('Invented answer.'), stored.includes(VALUE)])
      .toEqual([true, true, false]);
  });

  it.each<readonly [string, object, string, string]>([
    ['of an inner agent with no arguments', inner('c1', 'Look at it'), '{}', LISTED_FILE_DROP],
    ['of an inner agent with null arguments', inner('c1', 'Look at it', null), '{}', LISTED_FILE_DROP],
    ['of an inner agent with empty arguments', inner('c1', 'Look at it', {}), '{}', LISTED_FILE_DROP],
    ['of an inner agent with arguments', inner('c1', 'Run the tests', { command: 'npm test' }), '{"command":"npm test"}', 'done'],
    ['with no arguments field', { type: 'toolRequest', id: 'c1', toolCall: { status: 'success', value: { name: 'shell' } } },
      '{}', LISTED_FILE_DROP],
    ['with empty arguments', request('c1', 'todo__read', {}), '{}', 'done'],
  ])('keeps the call %s and judges if its result stays', async (_name, call, input, result) => {
    addSession();
    message('user', [text('Invented request.')]);
    message('assistant', [call]);
    message('user', [response('c1', 'done')]);

    await run();

    expect(texts()).toEqual(['Invented request.', input, result]);
  });

  it('drops the result of each script after one that reads a listed file, also in a later capture', async () => {
    const script = (id: string, code: string, output: string): void => {
      message('assistant', [request(id, 'execute_typescript', { code })]);
      message('user', [response(id, output)]);
    };
    addSession();
    message('user', [text('Invented request.')]);
    script('c1', 'return 1', line(CONTROL));
    script('c2', 'const kept = await developer__shell({ command: "cat .env" })', 'done');
    await run();
    script('c3', 'return kept', line(VALUE));
    message('assistant', [request('c4', 'shell', { command: 'cat notes.txt' })]);
    message('user', [response('c4', 'other output')]);

    await run();

    expect([everything().includes(VALUE), texts().includes(line(CONTROL)), texts().at(-1)])
      .toEqual([false, true, 'other output']);
  });

  it('judges each result by its own call when the model gives a call id again', async () => {
    addSession();
    message('user', [text('Invented request.')]);
    message('assistant', [request('c1', 'shell', { command: 'cat .env' })]);
    message('user', [response('c1', line(VALUE))]);
    message('assistant', [request('c1', 'shell', { command: 'cat notes.txt' })]);
    message('user', [response('c1', line(CONTROL))]);

    await run();

    expect([everything().includes(VALUE), everything().includes(CONTROL)]).toEqual([false, true]);
  });

  it.each(['before init', 'after init'])('stores nothing of a session below one that is not read, %s', async when => {
    if (when === 'after init') unwrap(coverAllAgents(p, { table: TABLE, clock: () => Date.parse(SINCE) }));
    addSession();
    talk('Invented request.', line(CONTROL));
    addSession('unread', { session_type: 'hidden' });
    addSession('child', { session_type: 'sub_agent', parent_session_id: 'unread' });
    message('user', [text(`Subagent ID: child\n\n${line(VALUE)}`)], { session: 'child' });
    addSession('grandchild', { session_type: 'sub_agent', parent_session_id: 'child' });
    message('user', [text(line(VALUE))], { session: 'grandchild' });

    await run();

    expect([everything().includes(CONTROL), everything().includes(VALUE)]).toEqual([true, false]);
  });

  it.each<readonly [string, object, readonly string[]]>([
    // The result of a call that was not read has no judged call.
    ['a deep input of a call', request('c1', 'shell', { command: 'ls', extra: DEEP }), [NO_CALL_DROP]],
    ['a deep part of an unknown kind', { type: 'invented', value: DEEP }, [NO_CALL_DROP]],
  ])('stores each other message of a session with %s', async (_name, part, kept) => {
    addSession();
    message('user', [text('Invented prompt before.')]);
    message('assistant', withDeep(JSON.stringify([part])));
    message('user', [response('c1', 'Invented result.')]);
    message('user', [text('Invented prompt after.')]);

    await run();

    expect([kinds(), texts()]).toEqual([['done'], ['Invented prompt before.', ...kept, 'Invented prompt after.']]);
    expect(side().unknown).toMatchObject([{ type: 'goose.damaged', count: 1 }]);
    expect([everything().includes(DEEP_TEXT), everything().includes('Invented result.')]).toEqual([false, false]);
  });

  it('gives a stored text to a search', async () => {
    addSession();
    talk('Invented request about the quillwort migration.', 'Invented answer.');
    await run();

    expect(texts().join(' ')).toContain('quillwort migration');
    expect(everything()).toContain('quillwort');
  });
});
