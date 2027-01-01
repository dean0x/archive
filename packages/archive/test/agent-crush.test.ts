import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAgentKey } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  crushCall, crushFinish, crushResult, crushText, inventedCrush,
} from '../../../tests/helpers/agent-databases.js';
import type { InventedCrush } from '../../../tests/helpers/agent-databases.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { settle } from '../../../tests/helpers/foreign-writer.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import type { FormRow } from '../src/agents/form.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader, ListedSession } from '../src/agents/readers.js';
import { AGENT_TABLE, sessionPlaces } from '../src/agents/table.js';
import type { AgentRow } from '../src/agents/table.js';

const CRUSH = unwrap(parseAgentKey('crush'));
const START = Date.parse('2026-12-29T09:00:00.000Z') / 1000;
const SESSION = '0b0e6c1e-1111-4222-8333-944455556666';
/** Invented values that no redaction rule masks. */
const VALUE = '4821-0093';

let root: string;
let folder: string;
let db: InventedCrush;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(homedir(), 'crush-root-')));
  folder = join(root, '.crush');
  db = inventedCrush(folder);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === CRUSH) as AgentReader;
const listing = (files: readonly string[] = [db.file]): readonly ListedSession[] =>
  unwrap(reader().list(files, LIST_LIMITS)).sessions;
const listed = (id = SESSION, files?: readonly string[]): ListedSession =>
  listing(files).find(one => one.id === id) as ListedSession;
const head = (id = SESSION) => unwrap(reader().head(listed(id), Buffer.alloc(32)));
const source = (id = SESSION, files?: readonly string[]) => unwrap(reader().source(listed(id, files), Buffer.alloc(32)));

/** All rows of one read. */
function read(id = SESSION, files?: readonly string[]) {
  const opened = unwrap(source(id, files).open(undefined));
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

const session = (id = SESSION, parent?: string, at = START): void => db.session(id, at, parent);
const user = (words: string, id?: string, to = SESSION): string =>
  db.message(to, 'user', [crushText(words), crushFinish('stop')], id === undefined ? {} : { id });
const answer = (words: string, id?: string, to = SESSION): string =>
  db.message(to, 'assistant', [crushText(words), crushFinish()], id === undefined ? {} : { id });

describe('the place of the Crush project list', () => {
  const row = AGENT_TABLE.find(one => one.key === 'crush') as AgentRow;
  const places = (env: NodeJS.ProcessEnv): unknown => unwrap(sessionPlaces(row, { HOME: '/home/u', ...env }));

  it.each<readonly [string, NodeJS.ProcessEnv, string]>([
    ['the default', {}, '/home/u/.local/share/crush/projects.json'],
    ['the data folder of the system', { XDG_DATA_HOME: '/data' }, '/data/crush/projects.json'],
    ['the folder of Crush', { XDG_DATA_HOME: '/data', CRUSH_GLOBAL_DATA: '/own' }, '/own/projects.json'],
    ['an empty variable', { CRUSH_GLOBAL_DATA: '' }, '/home/u/.local/share/crush/projects.json'],
  ])('is in %s', (_name, env, place) => {
    expect(places(env)).toEqual([place]);
  });
});

describe('the list of the Crush sessions', () => {
  it('gives each session by its id, with its start time', () => {
    session();
    user('Invented request.');

    expect(listing()).toEqual([expect.objectContaining({ id: SESSION })]);
    expect(head()).toEqual({
      nativeId: SESSION, folder: root, startedAt: '2026-12-29T09:00:00.000Z', parents: [],
    });
  });

  it('leaves out the session of the title and each session below it', () => {
    session();
    session(`title-${SESSION}`, SESSION);
    session('below-title', `title-${SESSION}`);
    session('sub', SESSION);

    expect(listing().map(one => one.id).toSorted()).toEqual([SESSION, 'sub'].toSorted());
  });

  it('leaves out each session below one that it can not take', () => {
    session();
    session('no-time');
    db.change(one => one.exec("UPDATE sessions SET created_at = 'soon' WHERE id = 'no-time'"));
    session('below', 'no-time');

    const given = unwrap(reader().list([db.file], LIST_LIMITS));

    expect([given.sessions.map(one => one.id), given.limited]).toEqual([[SESSION], true]);
  });

  it('gives the parent of a child session', () => {
    session();
    session('sub', SESSION, START + 10);

    expect(head('sub')).toMatchObject({ nativeId: 'sub', parents: [SESSION] });
  });

  it('gives one session for an id in two databases, with the rows of both, each one time', () => {
    const other = inventedCrush(join(root, 'second'));
    for (const one of [db, other]) {
      one.session(SESSION, START);
      one.message(SESSION, 'user', [crushText('Invented shared request.'), crushFinish('stop')], { id: 'shared', at: START + 1 });
    }
    db.message(SESSION, 'user', [crushText('Invented first request.'), crushFinish('stop')], { id: 'first', at: START + 2 });
    other.message(SESSION, 'user', [crushText('Invented second request.'), crushFinish('stop')], { id: 'second', at: START + 3 });
    const files = [db.file, other.file];

    expect(listing(files).map(one => [one.id, one.files.length])).toEqual([[SESSION, 2]]);
    const given = read(SESSION, files);
    expect([saidBy(given.rows), given.whole])
      .toEqual([['Invented shared request.', 'Invented first request.', 'Invented second request.'], true]);
  });

  it('takes a message of two databases from the one that changed it last, at its place in the order', () => {
    const other = inventedCrush(join(root, 'second'));
    const older = { id: 'twice', at: START + 1, updated: START + 1 };
    const newer = { id: 'twice', at: START + 1, updated: START + 9 };
    for (const one of [db, other]) one.session(SESSION, START);
    db.message(SESSION, 'user', [crushText('Invented old text.'), crushFinish('stop')], older);
    // Of the same second: the row number gives the order.
    db.message(SESSION, 'user', [crushText('Invented later request.'), crushFinish('stop')], { id: 'later', at: START + 1 });
    other.message(SESSION, 'user', [crushText('Invented new text.'), crushFinish('stop')], newer);

    expect(saidBy(read(SESSION, [db.file, other.file]).rows)).toEqual(['Invented new text.', 'Invented later request.']);
  });

  it('gives the sessions of the other databases when one can not be read, and says so', () => {
    session();
    user('Invented request.');
    const broken = inventedCrush(join(root, 'old'), undefined, 'delete');
    broken.session('lost', START);

    const given = unwrap(reader().list([broken.file, db.file], LIST_LIMITS));

    expect([given.sessions.map(one => one.id), given.unread]).toEqual([[SESSION], 'UNTRUSTED_FILE']);
  });

  it('gives no list when no database can be read', () => {
    const broken = inventedCrush(join(root, 'old'), undefined, 'delete');

    expect(reader().list([broken.file], LIST_LIMITS)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });

  it('changes no file of the database folder', () => {
    session();
    user('Invented request.');
    const before = snapshot(folder);

    read();

    expect(snapshot(folder)).toEqual(before);
  });

  it('changes its signal for a write in the same second as the read before', () => {
    session();
    const id = db.message(SESSION, 'assistant', [crushText('Invented part.')], { at: START + 1 });
    const signal = (): string => listed().files[0]?.signal ?? '';
    const before = signal();

    db.change(one => one.prepare('UPDATE messages SET parts = ? WHERE id = ?')
      .run(JSON.stringify([crushText('Invented part.'), crushFinish()]), id));

    expect(signal()).not.toBe(before);
  });
});

describe('the shape of the Crush database', () => {
  it('reads a database of an older release, with fewer columns', () => {
    const old = inventedCrush(join(root, 'v0'), `CREATE TABLE sessions (
      id TEXT PRIMARY KEY, parent_session_id TEXT, title TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, parts TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
    old.session(SESSION, START);
    old.message(SESSION, 'user', [crushText('Invented request.')]);

    expect(saidBy(read(SESSION, [old.file]).rows)).toEqual(['Invented request.']);
  });

  it.each<readonly [string, string]>([
    ['a view in the place of a table', 'CREATE TABLE sessions (id TEXT); CREATE VIEW messages AS SELECT 1 AS id;'],
    ['no table of Crush', 'CREATE TABLE other (id TEXT);'],
    ['a table with a column less', 'CREATE TABLE sessions (id TEXT); CREATE TABLE messages (id TEXT);'],
  ])('refuses %s', (_name, schema) => {
    const other = inventedCrush(join(root, 'other'), schema);

    expect(reader().list([other.file], LIST_LIMITS)).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it('refuses a database with no write-ahead log', () => {
    const old = inventedCrush(join(root, 'old'), undefined, 'delete');

    expect(reader().list([old.file], LIST_LIMITS)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });
});

describe('the rows of a Crush session', () => {
  beforeEach(() => session());

  it('gives each read from the start, with each row by its message id and the place of its part', () => {
    const prompt = user('Invented request.');
    const reply = db.message(SESSION, 'assistant', [
      { type: 'reasoning', data: { thinking: 'Invented thought.', signature: 'opaque' } }, crushText('Invented answer.'),
      crushCall('call_1', 'bash', { command: 'ls' }), crushFinish('tool_use'),
    ]);
    db.message(SESSION, 'tool', [crushResult('call_1', 'parser.ts\n'), crushFinish('stop')]);

    const given = read();

    expect([given.fromStart, given.whole]).toEqual([true, true]);
    expect(told(given.rows)).toEqual([
      `prompt|${prompt}|0|Invented request.`,
      `dropped|${reply}|0|reasoning`,
      `answer|${reply}|1|Invented answer.`,
      'tool_call|call_1|0|bash',
      'tool_result|call_1|0|parser.ts\n',
    ]);
  });

  it('orders the rows by time, then by their row number', () => {
    db.message(SESSION, 'user', [crushText('later')], { id: 'a', at: START + 5 });
    db.message(SESSION, 'user', [crushText('first of one second')], { id: 'z', at: START + 2 });
    db.message(SESSION, 'user', [crushText('second of one second')], { id: 'b', at: START + 2 });

    expect(saidBy(read().rows)).toEqual(['first of one second', 'second of one second', 'later']);
  });

  it('reads more rows than one query gives, in chunks', () => {
    for (let row = 0; row < 450; row += 1) user(`Invented request ${row}.`);

    const given = read();

    expect([given.rows.length, given.whole, given.chunks > 1]).toEqual([450, true, true]);
  });

  it('gives an empty whole read for a session with no message, and NOT_FOUND for a deleted one', () => {
    const made = source();
    expect(read()).toMatchObject({ rows: [], whole: true });

    db.change(one => one.exec('DELETE FROM sessions'));

    expect(made.open(undefined)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  describe('an answer with no finish part', () => {
    it('waits, with each row after it, and the read is not whole', () => {
      user('Invented request.');
      db.message(SESSION, 'assistant', [crushText('Invented part.'), crushCall('call_1', 'bash', { command: 'ls' })]);
      db.message(SESSION, 'tool', [crushResult('call_1', 'parser.ts\n'), crushFinish('stop')]);

      const given = read();

      expect([saidBy(given.rows), given.rows.length, given.whole]).toEqual([['Invented request.'], 1, false]);
    });

    it('counts when a later row that is not the result of its calls is there, as after a crash', () => {
      db.message(SESSION, 'assistant', [crushText('Invented part.'), crushCall('call_1', 'bash', { command: 'ls' })]);
      db.message(SESSION, 'tool', [crushResult('call_1', 'parser.ts\n'), crushFinish('stop')]);
      user('Invented next request.');

      const given = read();

      expect([given.rows.map(row => row.type), given.whole])
        .toEqual([['answer', 'tool_call', 'tool_result', 'prompt'], true]);
    });

    const BANG = { type: 'shell_command', data: { command: 'git status', output: 'clean', exit_code: 0 } };
    const REPORT = { type: 'sub_agent_report', data: { label: 'tests', output: 'All pass', failed: false } };

    it.each<readonly [string, 'user' | 'tool', readonly object[]]>([
      ['a command of the person', 'user', [BANG, crushFinish('stop')]],
      ['a command of the person with no finish part', 'user', [BANG]],
      ['the report of a subagent', 'user', [REPORT]],
      ['a finish part alone', 'user', [crushFinish('stop')]],
    ])('waits, with the row of %s that comes while it is written', (_what, role, parts) => {
      user('Invented request.');
      db.message(SESSION, 'assistant', [crushText('Invented part.'), crushCall('call_1', 'bash', { command: 'ls' })]);
      db.message(SESSION, role, parts);
      db.message(SESSION, 'tool', [crushResult('call_1', 'parser.ts\n'), crushFinish('stop')]);

      const given = read();

      expect([saidBy(given.rows), given.rows.length, given.whole]).toEqual([['Invented request.'], 1, false]);
    });

    it('gives the rows that waited in their order, when it counts', () => {
      db.message(SESSION, 'assistant', [crushText('Invented part.')]);
      db.message(SESSION, 'user', [BANG, crushFinish('stop')]);
      user('Invented next request.');

      expect(read().rows.map(row => row.type)).toEqual(['answer', 'tool_call', 'tool_result', 'prompt']);
    });

    it.each<readonly [string, () => void]>([
      ['a later answer', () => void answer('Invented second answer.')],
      ['a row of a text and a command', () =>
        void db.message(SESSION, 'user', [BANG, crushText('Invented next request.')])],
    ])('counts when %s is there', (_what, later) => {
      db.message(SESSION, 'assistant', [crushText('Invented part.')]);
      later();

      expect(saidBy(read().rows)[0]).toBe('Invented part.');
    });

    it('gives nothing of a row that a retry empties, and the answer one time when it is final', () => {
      user('Invented request.');
      const id = db.message(SESSION, 'assistant', [crushText('Invented first try.')]);
      const write = (parts: readonly object[]): void => db.change(one =>
        one.prepare('UPDATE messages SET parts = ? WHERE id = ?').run(JSON.stringify(parts), id));
      write([]);
      expect(saidBy(read().rows)).toEqual(['Invented request.']);

      write([crushText('Invented second try.'), crushFinish()]);

      expect(saidBy(read().rows)).toEqual(['Invented request.', 'Invented second try.']);
    });

    it('waits for its end while a second program writes it', { timeout: 30_000 }, async () => {
      db.change(one => one.prepare('UPDATE sessions SET id = ?').run('ses'));
      db.message('ses', 'user', [crushText('Invented request.')], { at: START });
      const writer = fileURLToPath(new URL('../../../tests/helpers/foreign-writer.ts', import.meta.url));
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', writer, db.file, 'stream'],
        { stdio: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' });
      const closed = once(child, 'close');
      try {
        await once(child.stdout, 'data');
        // A read at a bad moment gives `LOCK_BUSY`, which a later try passes.
        let during = 0;
        for (let tries = 0; tries < 200 && during < 3; tries += 1) {
          let one: ReturnType<typeof read>;
          try {
            one = read('ses');
          } catch (cause) {
            expect((cause as Error).message).toBe('LOCK_BUSY');
            continue;
          }
          during += 1;
          expect([saidBy(one.rows), one.whole]).toEqual([['Invented request.'], false]);
        }
        expect(during).toBe(3);
      } finally {
        child.stdin.end();
        await closed;
        settle(db.file);
      }

      expect(saidBy(read('ses').rows)).toEqual(['Invented request.', 'Invented whole answer.']);
    });
  });

  it('gives the same rows after a new finish part and a repaired mark', () => {
    const id = db.message(SESSION, 'assistant', [
      crushText('Invented answer.'), crushCall('call_1', 'bash', { command: 'ls' }, { finished: false }), crushFinish('tool_use'),
    ]);
    const before = read().rows;

    db.change(one => one.prepare('UPDATE messages SET parts = ?, updated_at = updated_at + 9 WHERE id = ?').run(JSON.stringify([
      crushText('Invented answer.'), crushCall('call_1', 'bash', { command: 'ls' }), crushFinish('canceled', { time: START + 9 }),
    ]), id));

    expect(read().rows).toEqual(before);
  });

  it('keeps two calls of one id apart, each with its result', () => {
    for (const words of ['first', 'second']) {
      db.message(SESSION, 'assistant', [crushCall('call_1', 'bash', { command: 'ls' }), crushFinish('tool_use')]);
      db.message(SESSION, 'tool', [crushResult('call_1', words), crushFinish('stop')]);
    }

    expect(told(read().rows)).toEqual([
      'tool_call|call_1|0|bash', 'tool_result|call_1|0|first', 'tool_call|call_1#2|0|bash', 'tool_result|call_1#2|0|second',
    ]);
  });

  it('gives the summary of a compaction', () => {
    const id = db.message(SESSION, 'assistant', [crushText('Invented summary.'), crushFinish()], { summary: true });

    expect(told(read().rows)).toEqual([`summary|${id}|0|Invented summary.`]);
  });

  it.each<readonly [string, object]>([
    ['a hidden text', crushText('Implement the plan.', { hidden: true })],
    ['the request after an automatic compaction', crushText(
      'The previous session was interrupted because it got too long, the initial user request was: `Invented.`')],
    ['the push after a call written as text', crushText('Your last reply wrote a tool call as plain text, so nothing ran.')],
    ['a loaded skill', crushText('<loaded_skill><name>invented</name></loaded_skill>')],
    ['a push of a channel', crushText('<channel source="invented">Invented.</channel>')],
  ])('marks %s as no prompt of a person', (_name, part) => {
    db.message(SESSION, 'user', [part, crushFinish('stop')]);
    user('Invented typed request.');

    expect(marks(read().rows)).toEqual(['no', 'claimed']);
  });

  it('claims no prompt of a child session', () => {
    session('sub', SESSION);
    user('Invented task of the model.', undefined, 'sub');

    expect(marks(read('sub').rows)).toEqual(['no']);
  });

  it('gives the command of the person as a call, and its output as the result', () => {
    const id = db.message(SESSION, 'user', [
      { type: 'shell_command', data: { command: 'git status', output: 'clean', exit_code: 0 } }, crushFinish('stop'),
    ]);

    const rows = read().rows;

    expect(told(rows)).toEqual([`tool_call|shell:${id}:0|0|shell_command`, `tool_result|shell:${id}:0|0|clean`]);
    expect(rows[0]).toMatchObject({ use: { class: 'shell', commands: ['git status'] } });
  });

  it('takes no context, attachment, side data or metadata', () => {
    db.message(SESSION, 'user', [
      crushText('Invented request.', { context: `<host_context>${VALUE}</host_context>` }),
      { type: 'binary', data: { Path: 'notes.txt', MIMEType: 'text/plain', Data: Buffer.from(VALUE).toString('base64') } },
      { type: 'binary', data: { Path: 'a.png', MIMEType: 'image/png', Data: VALUE } },
      { type: 'image_url', data: { url: `https://example.com/${VALUE}.png`, detail: 'low' } },
    ]);
    db.message(SESSION, 'assistant', [
      { type: 'reasoning', data: { thinking: VALUE, signature: VALUE, redacted_data: VALUE } },
      crushCall('call_1', 'view', { file_path: 'a.ts' }), crushFinish('tool_use'),
    ]);
    db.message(SESSION, 'tool', [crushResult('call_1', 'export {};', {
      metadata: JSON.stringify({ content: VALUE }), data: VALUE, mime_type: 'image/png',
    })]);

    const rows = read().rows;

    expect(JSON.stringify(rows)).not.toContain(VALUE);
    expect(rows.flatMap(row => (row.type === 'dropped' ? [row.what] : [])))
      .toEqual(['encoded', 'picture', 'picture', 'reasoning', 'picture']);
  });

  it('gives the error of a finish part as a note', () => {
    const id = db.message(SESSION, 'assistant',
      [crushFinish('error', { message: 'Invented failure', details: 'The invented provider did not answer.' })]);

    expect(told(read().rows)).toEqual([`note|${id}|0|Invented failure\nThe invented provider did not answer.`]);
  });

  it('gives nothing for the report of a subagent or of a job', () => {
    db.message(SESSION, 'user', [{
      type: 'sub_agent_report', data: { label: 'tests', output: VALUE, failed: false, model: 'p/m', job: '003' },
    }, crushFinish('stop')]);

    expect(read().rows).toEqual([]);
  });

  it('gives the answer to a question as a result, never as a prompt', () => {
    db.message(SESSION, 'assistant', [crushCall('call_1', 'question', { question: 'Invented?' }), crushFinish('tool_use')]);
    db.message(SESSION, 'tool', [crushResult('call_1', 'User answered: yes')]);

    expect(read().rows.map(row => row.type)).toEqual(['tool_call', 'tool_result']);
  });

  it('names an unknown part and a damaged row, and goes on', () => {
    db.message(SESSION, 'user', [{ type: 'hologram', data: { x: VALUE } }, crushText('Invented request.')]);
    db.message(SESSION, 'user', 'no list');
    db.message(SESSION, 'system' as 'user', [crushText('Invented rules.')]);
    answer('Invented answer.');

    const given = read();

    expect(told(given.rows).map(row => row.split('|').filter((_, at) => at !== 1).join('|'))).toEqual([
      'unknown|0|crush.hologram', 'prompt|1|Invented request.', 'unknown|0|crush.damaged', 'unknown|0|crush.damaged',
      'answer|0|Invented answer.',
    ]);
    expect([given.whole, JSON.stringify(given.rows).includes(VALUE)]).toEqual([false, false]);
  });
});
