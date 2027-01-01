import {
  appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile, SourceOffsets } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { DEEP, DEEP_TEXT, withDeep } from '../../../tests/helpers/deep-value.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { sourceFolder } from '../../../tests/helpers/transcript.js';
import type { FormRow, FormSource } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { ingestSession } from '../src/agents/ingest.js';
import type { IngestResult } from '../src/agents/ingest.js';
import { kimiSource, readKimiSession } from '../src/agents/kimi.js';
import type { KimiOptions } from '../src/agents/kimi.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import { checkActiveProject } from '../src/project.js';
import { LISTED_FILE_DROP, NO_CALL_DROP } from '../src/redact/secret-files.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readSource } from '../src/store/sources.js';
import { readState } from '../src/store/state.js';

const KIMI = unwrap(parseAgentKey('kimi-code'));
const SESSION = 'session_3aef7b29-3ff2-4573-9f98-47a55169da02';
const FORK = 'session_584ded8b-8f80-4107-96a6-2e96496f8eac';
const MS = Date.parse('2026-12-30T09:00:00.000Z');
const AT = new Date(MS).toISOString();
/** A picture of one point. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const URL = `data:image/png;base64,${PNG}`;
/** An invented value that no redaction rule masks, so only the rule for secret files keeps it out. */
const VALUE = '4821-0093';
const ENV = `CARD_PIN=${VALUE}\n`;

type Raw = Record<string, unknown>;

let p: ProjectRef;
let home: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
  home = sourceFolder();
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(home, { recursive: true });
});

const metadata = { type: 'metadata', protocol_version: '1.5', created_at: MS };
const record = (type: string, more: Raw = {}, time = MS): Raw => ({ type, agentId: 'main', ...more, time });
const message = (value: Raw, time = MS): Raw => record('context.append_message', { message: value }, time);
const say = (text: string): Raw => ({ type: 'text', text });
const userOrigin = { kind: 'user' };
/** A message of the role user. `null` gives one with no origin. */
const user = (text: string, origin: Raw | null = userOrigin, time = MS): Raw =>
  message({ role: 'user', content: [say(text)], toolCalls: [], id: 'msg_01', ...(origin ? { origin } : {}) }, time);
const loop = (event: Raw, time = MS): Raw => record('context.append_loop_event', { event }, time);
const answer = (text: string, time = MS): Raw =>
  loop({ type: 'content.part', uuid: 'invented-uuid', part: { type: 'text', text } }, time);
const toolCall = (toolCallId: string, name: string, args: Raw): Raw =>
  loop({ type: 'tool.call', uuid: 'invented-uuid', toolCallId, name, args });
const toolResult = (toolCallId: string, output: unknown): Raw =>
  loop({ type: 'tool.result', toolCallId, result: { output, isError: false } });
const injection = (text: string): Raw => user(text, { kind: 'injection', variant: 'date_change' });
/** The three records of one undo. */
const undo = (count: number): Raw[] => [
  record('agent.switched', { branch: 'b1', reason: 'undo', base: { branch: 'main', line: 2 }, turns: count }),
  record('context.undo', { count }),
  record('context.undone', { turns: count }),
];
const compaction = (summary: string): Raw => record('context.apply_compaction', { summary, compactedCount: 2 });

const text = (rows: readonly Raw[]): string => rows.map(value => `${JSON.stringify(value)}\n`).join('');
const sessionDir = (id = SESSION, workspace = 'wd_work_6eda004cb6f1'): string => join(home, 'sessions', workspace, id);
const wireOf = (agent = 'main', id = SESSION): string => join(sessionDir(id), 'agents', agent, 'wire.jsonl');
const stateOf = (over: Raw = {}, id = SESSION): Raw => ({ id, version: 2, cwd: p.root, createdAt: MS, ...over });
const indexRow = (id = SESSION, workDir = p.root): Raw => ({ sessionId: id, sessionDir: sessionDir(id), workDir });

function write(rows: readonly Raw[] | string, agent = 'main', id = SESSION): string {
  const path = wireOf(agent, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof rows === 'string' ? rows : text([metadata, ...rows]));
  return path;
}

/** One session: its state, its row in the index and its main file. */
function session(rows: readonly Raw[] | string, state: Raw = stateOf(), id = SESSION): string {
  const path = write(rows, 'main', id);
  writeFileSync(join(sessionDir(id), 'state.json'), JSON.stringify(state));
  appendFileSync(join(home, 'session_index.jsonl'), text([indexRow(id)]));
  return path;
}

const key = (): Buffer => Buffer.from(unwrap(readState(p)).hmac_key, 'hex');
const place = (): string => join(home, 'sessions');
const filesOf = (main: string, subs: readonly string[] = []): KimiOptions['files'] => [
  { path: main, name: 'main' },
  ...subs.map(agent => ({ path: join(dirname(dirname(main)), agent, 'wire.jsonl'), name: `agent-${agent}.jsonl` })),
];
const source = (main: string, subs: readonly string[] = [], over: Partial<KimiOptions> = {}): FormSource =>
  unwrap(kimiSource({ files: filesOf(main, subs), place: place(), key: key(), ...over }));

async function ingest(main: string, subs: readonly string[] = [], over: Partial<KimiOptions> = {}): Promise<IngestResult> {
  return unwrap(await ingestSession(p, source(main, subs, over), { runner: linearRunner }));
}

/** All rows of one read. */
function read(from: FormSource, offsets?: SourceOffsets) {
  const opened = unwrap(from.open(offsets));
  const rows: FormRow[] = [];
  let chunks = 0;
  for (; chunks < 1_000; chunks += 1) {
    const chunk = unwrap(opened.next());
    rows.push(...chunk.rows);
    if (chunk.done) break;
  }
  return { rows, chunks: chunks + 1, fromStart: opened.fromStart };
}

const rowsOf = (rows: readonly Raw[]): FormRow[] => read(source(session(rows))).rows;

/** The type, the call id and the text of each row, as far as a row has them. */
const told = (rows: readonly FormRow[]): string[] => rows.map(value => [
  value.type, 'callId' in value ? value.callId : '',
  'text' in value ? value.text : value.type === 'dropped' ? value.what : value.type === 'unknown' ? value.name : '',
].join('|'));

const idOf = (native = SESSION): SessionId => unwrap(sessionIdFor('reader', KIMI, native));
const events = (native = SESSION): readonly ArchiveEvent[] => storedEvents(p, idOf(native));
const texts = (native = SESSION): string[] => events(native).map(value => value.text);
const paths = (native = SESSION) => unwrap(pathsForHeader(unwrap(findHeader(p, idOf(native)))));
const offsets = (): SourceOffsets => unwrap(readSource(p, paths())) as SourceOffsets;

function side(native = SESSION): SideFile {
  const found = unwrap(readSideFile(p, paths(native)));
  if (found.state !== 'known') throw new Error(`side file is ${found.state}`);
  return found.side;
}

/** The texts of the events that are marked as undone. */
const undone = (): string[] => events()
  .filter(event => side().undone.some(([from, to]) => event.seq >= from && event.seq <= to))
  .map(event => event.text);

const stored = (needle: string): boolean => readdirSync(p.root, { recursive: true, withFileTypes: true })
  .filter(item => item.isFile() && item.name !== '.env')
  .some(item => readFileSync(join(item.parentPath, item.name)).includes(needle));

/** Records that say nothing for the Archive. */
const SILENT = [
  'turn.prompt', 'turn.steer', 'turn.ended', 'turn.cancel', 'prompt.completed', 'prompt.aborted', 'usage.record',
  'profile.bind', 'llm.request', 'llm.tools_snapshot', 'tools.settled', 'tool_select.initialized', 'plugin.session_start',
  'environment.set_binding', 'changeNotifier.snapshot', 'agent.switched', 'context.undone', 'forked',
  'full_compaction.begin', 'full_compaction.complete', 'interaction.request', 'interaction.resolved',
  'permission.record_approval_result', 'subagent.spawned', 'subagent.completed', 'task.started', 'config.update',
];

describe('the rows of a session file', () => {
  const conversation = (): Raw[] => [
    ...SILENT.map(type => record(type)),
    message({
      role: 'user', content: [say('Invented first part.'), say('Invented second part.'), { type: 'image_url', imageUrl: { url: URL } }],
      toolCalls: [], id: 'msg_01', origin: userOrigin,
    }),
    loop({ type: 'step.begin' }),
    loop({ type: 'content.part', part: { type: 'think', think: 'Invented thought.' } }),
    answer('Invented answer one.'),
    toolCall('call_ls', 'Bash', { command: 'ls src' }),
    toolResult('call_ls', [say('index.ts\n'), { type: 'image_url', imageUrl: { url: URL } }]),
    loop({ type: 'step.end' }),
    compaction('Invented summary.'),
  ];

  it('gives each invented text one time, with the call id for a call and an id of its own for each row', () => {
    const rows = rowsOf(conversation());

    expect(told(rows)).toEqual([
      'prompt||Invented first part.Invented second part.', 'dropped||picture', 'dropped||reasoning',
      'answer||Invented answer one.', 'tool_call|call_ls|', 'tool_result|call_ls|index.ts\n', 'dropped||picture',
      'summary||Invented summary.',
    ]);
    expect(new Set(rows.map(row => `${row.nativeId}|${row.part}`)).size).toBe(rows.length);
    expect(rows.every(row => row.nativeId?.startsWith('main@'))).toBe(true);
  });

  it('gives a call its arguments with the use that the table reads, and each row its time', () => {
    const rows = rowsOf(conversation());
    const [made] = rows.filter(row => row.type === 'tool_call');

    expect(made?.type === 'tool_call' && [made.callId, made.tool, made.input, made.use.commands, made.time])
      .toEqual(['call_ls', 'Bash', { command: 'ls src' }, ['ls src'], { at: AT, exact: true }]);
  });

  it('gives an unknown row with the name of its type, never with its content', () => {
    const rows = rowsOf([
      record('invented.record', { secret: 'Invented content.' }), loop({ type: 'invented_event', data: 'Invented content.' }),
      loop({ type: 'content.part', part: { type: 'invented_part', data: 'Invented content.' } }),
      message({ role: 'invented_role', content: 'Invented content.' }),
    ]);

    expect(told(rows)).toEqual([
      'unknown||invented.record', 'unknown||loop.invented_event', 'unknown||content.invented_part',
      'unknown||message.invented_role',
    ]);
    expect(JSON.stringify(rows)).not.toContain('Invented content.');
  });

  it('counts a line that is no JSON and a record with another form as damaged, and goes on', () => {
    const path = session([]);
    appendFileSync(path, [
      'Invented text that is no JSON', '{"time":1}', '', JSON.stringify(record('context.undo', { count: 'two' })),
      JSON.stringify(record('context.append_message')), JSON.stringify(loop({ type: 'tool.call', name: 'Read' })),
      JSON.stringify(user('Invented.')), '',
    ].join('\n'));

    expect(told(read(source(path)).rows)).toEqual([
      'unknown||damaged', 'unknown||damaged', 'unknown||damaged', 'unknown||damaged', 'unknown||damaged',
      'prompt||Invented.',
    ]);
  });

  it('leaves a line that is cut for a later read', async () => {
    const path = session([user('Invented one.')]);
    const next = JSON.stringify(answer('Invented two.'));
    appendFileSync(path, next.slice(0, 20));
    await ingest(path);
    expect(texts()).toEqual(['Invented one.']);

    appendFileSync(path, `${next.slice(20)}\n`);
    expect(await ingest(path)).toMatchObject({ added: 1, fromStart: false });
    expect(texts()).toEqual(['Invented one.', 'Invented two.']);
  });

  it('reads a rewritten file from its start, takes an empty one, and adds no stored row again', async () => {
    const path = session([user('Invented one.')]);
    await ingest(path);
    // Kimi Code writes its file again for a newer protocol: another first record, the same other records.
    writeFileSync(path, text([{ ...metadata, min_protocol_version: '1.5' }, user('Invented one.'), answer('Invented two.')]));

    expect(await ingest(path)).toMatchObject({ added: 1, fromStart: true });
    expect(texts()).toEqual(['Invented one.', 'Invented two.']);
    write('');
    expect(await ingest(path)).toMatchObject({ added: 0, fromStart: true });
  });

  it('gives the same rows in chunks as in one read', () => {
    const path = session([user('Invented one.'), answer('Invented two.'), ...undo(1), user('Invented three.')]);
    write([user('Invented task.', { kind: 'system_trigger' })], 'agent-0');
    const chunked = read(source(path, ['agent-0'], { maxBytes: 1 }));

    expect(chunked.chunks).toBeGreaterThan(5);
    expect(chunked.rows).toEqual(read(source(path, ['agent-0'])).rows);
  });
});

describe('a message', () => {
  const marks = (rows: readonly FormRow[]) => rows
    .flatMap(row => row.type === 'prompt' ? [[row.mark, row.imported]] : []);

  it('is later for the person, and no and imported with no origin', () => {
    expect(marks(rowsOf([user('Invented typed text.'), user('Invented imported text.', null)])))
      .toEqual([['later', false], ['no', true]]);
  });

  it.each(['injection', 'system_trigger', 'skill_activation', 'compaction_summary', 'background_task', 'cron_job',
    'hook_result', 'plugin_command', 'an_invented_kind'])('is no for the origin %s', kind => {
    expect(marks(rowsOf([user('Invented text.', { kind, trigger: 'user-slash' })]))).toEqual([['no', false]]);
  });

  it('is stored as system for each of them', async () => {
    await ingest(session([user('Invented typed text.'), injection('Invented injected text.')]));

    expect(side().prompts.map(([, , mark]) => mark)).toEqual(['later', 'no']);
    expect(events().map(value => value.kind)).toEqual(['system', 'system']);
  });

  it('gives the rows of an imported answer and of an imported tool result', () => {
    const rows = rowsOf([
      message({
        role: 'assistant', content: [say('Invented answer.')],
        toolCalls: [{ type: 'function', id: 'call_1', function: { name: 'Bash', arguments: '{"command":"ls"}' } }],
      }),
      message({ role: 'tool', content: [say('index.ts')], toolCalls: [], toolCallId: 'call_1' }),
      message({ role: 'system', content: [say('Invented system rule.')], toolCalls: [] }),
    ]);

    expect(told(rows)).toEqual(['answer||Invented answer.', 'tool_call|call_1|', 'tool_result|call_1|index.ts']);
    expect(rows.map(row => 'imported' in row && row.imported)).toEqual([true, true, true]);
    expect(rows[1]?.type === 'tool_call' && rows[1].use.commands).toEqual(['ls']);
  });
});

const shell = (phase: 'input' | 'output', content: string): Raw => user(content, { kind: 'shell_command', phase });
const shellInput = (command: string): Raw => shell('input', `<bash-input>\n${command}\n</bash-input>`);
const shellOutput = (out: string): Raw => shell('output', `<bash-stdout>${out}</bash-stdout><bash-stderr></bash-stderr>`);

describe('a command that the person runs', () => {
  it('is a call of the shell tool and its result', () => {
    const rows = rowsOf([shellInput('ls &amp;&amp; cat &quot;a.txt&quot;'), shellOutput('index.ts')]);
    const [made] = rows;

    expect(rows.map(row => row.type)).toEqual(['tool_call', 'tool_result']);
    expect(made?.type === 'tool_call' && [made.tool, made.input]).toEqual(['Bash', { command: 'ls && cat "a.txt"' }]);
  });

  it('drops the output of a command that reads a listed file, also over two reads', async () => {
    const path = session([shellInput('cat .env')]);
    await ingest(path);
    appendFileSync(path, text([shellOutput(ENV)]));
    await ingest(path);

    expect(stored(VALUE)).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  it('drops an output that has no command before it', async () => {
    await ingest(session([shellOutput(ENV)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual([NO_CALL_DROP]);
  });

  it('judges each command by itself, also after a command of a listed file with no output', async () => {
    await ingest(session([
      shellInput('cat .env'), shellOutput(ENV), shellInput('tail .env'), shellInput('npm test'), shellOutput('all green'),
    ]));

    expect(stored(VALUE)).toBe(false);
    expect(texts().at(-1)).toBe('all green');
  });

  it('gives a second output of one command to no command', async () => {
    await ingest(session([shellInput('ls'), shellOutput('index.ts'), shellOutput(ENV)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual(['{"command":"ls"}', 'index.ts', NO_CALL_DROP]);
  });

  it('reads from the start for an output whose command is before the stored place', async () => {
    const path = session([shellInput('ls')]);
    await ingest(path);
    appendFileSync(path, text([shellOutput('index.ts')]));

    expect(await ingest(path)).toMatchObject({ added: 1, fromStart: true });
    expect(texts()).toEqual(['{"command":"ls"}', 'index.ts']);
  });

  it('drops an output of a later read that has no command at all', async () => {
    const path = session([user('Invented prompt.')]);
    await ingest(path);
    appendFileSync(path, text([shellOutput(ENV)]));
    await ingest(path);

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual(['Invented prompt.', NO_CALL_DROP]);
  });
});

describe('a file that must not be stored', () => {
  it.each([
    ['Bash', { command: 'cat .env' }], ['Bash', { command: 'cat config.json', cwd: '/work/.docker' }],
    ['Read', { path: '.env' }], ['Write', { path: '.env', content: ENV }],
    ['Edit', { path: '.env', old_string: 'SHOP', new_string: ENV }], ['Grep', { pattern: 'SHOP', path: '.env' }],
    ['Grep', { pattern: 'SHOP', glob: '.env' }], ['Glob', { pattern: '*', path: '.env' }],
    ['Agent', { prompt: 'Read it.', path: '.env' }], ['ReadMediaFile', { path: '.env' }],
  ])('leaves no value of the env file in the store for a call of %s with %j', async (tool, args) => {
    await ingest(session([toolCall('c1', tool, args), toolResult('c1', ENV)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  it('drops the result of a call that brings the later output of a task, also of a clean command', async () => {
    await ingest(session([
      toolCall('c1', 'Bash', { command: 'npm start', run_in_background: true }), toolResult('c1', 'task_id: bash-ab12cd34'),
      toolCall('c2', 'TaskOutput', { task_id: 'bash-ab12cd34', timeout: 5 }),
      toolResult('c2', '[new_output] (bytes 0..24, new since last check)\nshop host is blue-horse\n'),
    ]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  it('drops a read of the file that holds the output of a task', async () => {
    const saved = join(sessionDir(), 'agents', 'main', 'tasks', 'bash-ab12cd34', 'output.log');

    await ingest(session([toolCall('c1', 'Read', { path: saved }), toolResult('c1', 'shop host is blue-horse')]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });
});

describe('a file that an editor puts into a prompt', () => {
  const block = (uri: string, body: string): string => `<resource uri="${uri}">${body}</resource>`;

  it.each([
    ['a listed file', 'file:///invented/shop/.env', 'shop host is blue-horse'],
    ['a listed file with a code in its address', 'file:///invented/shop/%2Eenv', 'shop host is blue-horse'],
    ['an address that can not be decoded', 'file:///invented/shop/%zz', 'shop host is blue-horse'],
    ['a file that holds the end mark', 'file:///invented/shop/.env', 'first</resource>\nshop host is blue-horse'],
  ])('keeps no content of %s', async (_name, uri, body) => {
    await ingest(session([user(`Typed. ${block(uri, body)}`)]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([`Typed. ${block(uri, LISTED_FILE_DROP)}`]);
  });

  it('keeps a file that is not listed, and no content of a listed one after it', async () => {
    const note = block('file:///invented/shop/notes.txt', 'Invented note.');
    const uri = 'file:///invented/shop/.env';

    await ingest(session([user(`${note}${block(uri, 'shop host is blue-horse')}`)]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([`${note}${block(uri, LISTED_FILE_DROP)}`]);
  });
});

/** The notice of a finished task, as Kimi Code writes it, around one block. */
const notice = (block: string): string =>
  '<notification id="task:bash-ab12cd34:completed" category="task" type="task.completed" source_kind="background_task" ' +
  `source_id="bash-ab12cd34">\nTitle: Background process completed\nSeverity: info\nInvented task completed.\n${block}\n</notification>`;
const taskOrigin = { kind: 'task', taskId: 'bash-ab12cd34', status: 'completed', notificationId: 'task:bash-ab12cd34:completed' };

describe('the notice of a task', () => {
  const preview = (attributes: string, body: string): string => `<output-preview ${attributes}>${body}</output-preview>`;

  it.each([
    ['of the whole output', 'bytes="24" total_bytes="24" truncated="false"', '\nComplete task output:\nshop host is blue-horse\n'],
    ['of the end of the output', 'bytes="24" total_bytes="90000" truncated="true"', '\nshop host is blue-horse\n'],
    ['of a task that may still write', 'bytes="24"', '\nshop host is blue-horse\n'],
    ['whose output holds the end mark', 'bytes="60"', '\nfirst\n</output-preview>\nshop host is blue-horse\n'],
  ])('keeps no output %s', async (_name, attributes, body) => {
    await ingest(session([user(notice(preview(attributes, body)), taskOrigin)]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([notice(preview(attributes, NO_CALL_DROP))]);
  });

  it('keeps such a block in a prompt of the person', async () => {
    const typed = notice(preview('bytes="24"', '\nInvented typed text.\n'));

    await ingest(session([user(typed)]));

    expect(texts()).toEqual([typed]);
  });
});

describe('the notice of a command of the person that moved to the background', () => {
  const backgrounded = (value: string): Raw => user(value, { kind: 'injection', variant: 'shell_command_backgrounded' });
  /** The notice as Kimi Code writes it: the facts of the task, then the output so far to the end of the text. */
  const HEAD = 'task_id: bash-ab12cd34\nstatus: running\nautomatic_notification: true';
  const MARK = '\n\nforeground_output:\n';

  it.each(['cat .env && npm run dev', 'npm run dev'])('keeps no output of %s', async command => {
    const output = `shop host is blue-horse${MARK}shop port is red-fox\n[foreground output truncated]`;

    await ingest(session([shellInput(command), backgrounded(`${HEAD}${MARK}${output}`)]));

    expect([stored('blue-horse'), stored('red-fox')]).toEqual([false, false]);
    expect(texts()[1]).toBe(`${HEAD}${MARK}${NO_CALL_DROP}`);
  });

  it('keeps such a text in a prompt of the person', async () => {
    const typed = `Why does the notice end so?${MARK}Invented typed text.`;

    await ingest(session([user(typed)]));

    expect(texts()).toEqual([typed]);
  });
});

/** Two turns, with an injected message in the second one. */
const twoTurns = (): Raw[] => [
  user('Invented one.'), answer('Invented answer one.'), user('Invented two.'), injection('Invented date.'),
  answer('Invented answer two.'),
];
const TWO = ['Invented two.', 'Invented date.', 'Invented answer two.'];

describe('an undo and a clear', () => {
  const markedRows = (rows: readonly Raw[]): string[] => {
    const all = read(source(session(rows))).rows;
    const out = new Set<number>();
    all.forEach((row, at) => {
      if (row.type === 'undone' && 'row' in row.from) for (let from = row.from.row; from < at; from += 1) out.add(from);
    });
    return all.flatMap((row, at) => (out.has(at) && 'text' in row ? [row.text] : []));
  };

  it('marks the rows from the last message of the person, and keeps the rows before it', async () => {
    await ingest(session([...twoTurns(), ...undo(1), user('Invented three.')]));

    expect(undone()).toEqual(TWO);
    expect(texts()).toEqual(['Invented one.', 'Invented answer one.', ...TWO, 'Invented three.']);
  });

  it('counts a skill that the person started, and no injected message', () => {
    const skill = user('Invented skill.', { kind: 'skill_activation', trigger: 'user-slash' });
    const model = user('Invented skill of the model.', { kind: 'skill_activation', trigger: 'model' });

    expect(markedRows([user('Invented one.'), skill, model, injection('Invented date.'), ...undo(1)]))
      .toEqual(['Invented skill.', 'Invented skill of the model.', 'Invented date.']);
    expect(markedRows([user('Invented one.'), answer('Invented a.'), skill, ...undo(2)]))
      .toEqual(['Invented one.', 'Invented a.', 'Invented skill.']);
  });

  it('counts two undos one after the other', () => {
    expect(markedRows([...twoTurns(), ...undo(1), user('Invented three.'), ...undo(2)]))
      .toEqual(['Invented one.', 'Invented answer one.', ...TWO, 'Invented three.']);
  });

  it('does not go back past a compaction', () => {
    expect(markedRows([user('Invented one.'), compaction('Invented summary.'), user('Invented two.'), ...undo(5)]))
      .toEqual(['Invented two.']);
  });

  it('does not go back past the summary message of a compaction', () => {
    const summary = user('Invented summary.', { kind: 'compaction_summary' });

    expect(markedRows([user('Invented one.'), summary, user('Invented two.'), ...undo(5)])).toEqual(['Invented two.']);
  });

  it('takes an undo of no message as damaged, and marks nothing', () => {
    expect(markedRows([...twoTurns(), ...undo(0)])).toEqual([]);
  });

  it('marks all rows of its file for a clear', () => {
    expect(markedRows([user('Invented one.'), compaction('Invented summary.'), record('context.clear'), user('Invented two.')]))
      .toEqual(['Invented one.', 'Invented summary.']);
  });

  it.each([['an undo', undo(1)], ['a clear', [record('context.clear')]]])(
    'asks for a read from the start for %s in a later read, and adds no event for a stored row', async (_name, records) => {
      const path = session(twoTurns());
      await ingest(path);
      appendFileSync(path, text(records));

      expect(await ingest(path)).toMatchObject({ added: 0, fromStart: true });
      expect(undone()).toContain('Invented two.');
      expect(texts()).toHaveLength(5);
      appendFileSync(path, text([user('Invented next.')]));
      expect(await ingest(path)).toMatchObject({ added: 1, fromStart: false });
    });
});

describe('a session with a subagent', () => {
  const task = (): Raw[] => [user('Invented task.', { kind: 'system_trigger' }), answer('Invented sub answer.')];

  it('gives the rows of its file with the id of the subagent', async () => {
    const path = session([user('Invented prompt.')]);
    write(task(), 'agent-0');

    await ingest(path, ['agent-0']);

    expect(events().map(value => [value.agent, value.text])).toEqual([
      ['main', 'Invented prompt.'], ['sub:agent-0', 'Invented task.'], ['sub:agent-0', 'Invented sub answer.'],
    ]);
  });

  it('reads all files from their start for a new file, and adds only its rows', async () => {
    const path = session([user('Invented prompt.')]);
    await ingest(path);
    write(task(), 'agent-0');

    expect(await ingest(path, ['agent-0'])).toMatchObject({ added: 2, fromStart: true });
    appendFileSync(wireOf('agent-0'), text([answer('Invented last.')]));
    expect(await ingest(path, ['agent-0'])).toMatchObject({ added: 1, fromStart: false });
    expect(offsets().files).toHaveProperty(['agent-agent-0.jsonl']);
  });
});

/** The texts of the events that are marked as replaced by another one. */
const replaced = (): string[] => events()
  .filter(event => side().replaced.some(([old]) => event.seq === old)).map(event => event.text);

const called = (): string[] => events().map(value => `${value.agent}|${value.kind}|${value.text}`);

describe('two calls with the same id', () => {
  const pair = (path: string, out: string, time = MS): Raw[] => [
    { ...toolCall('Read:0', 'Read', { path }), time }, { ...toolResult('Read:0', out), time },
  ];

  it('stay two calls in the main agent and a subagent, and no one is replaced', async () => {
    const path = session(pair('a.ts', 'Invented a.'));
    write(pair('b.ts', 'Invented b.'), 'agent-0');

    await ingest(path, ['agent-0']);

    expect(called()).toEqual([
      'main|tool_use|{"path":"a.ts"}', 'main|tool_result|Invented a.',
      'sub:agent-0|tool_use|{"path":"b.ts"}', 'sub:agent-0|tool_result|Invented b.',
    ]);
    expect(replaced()).toEqual([]);
  });

  it('judge each result by its own call, also for a subagent and also after a hit', async () => {
    // The main call of a listed file has no result yet when the call of the subagent is read.
    const path = session([toolCall('Read:1', 'Read', { path: '.env' })]);
    write([toolCall('Read:1', 'Read', { path: 'a.ts' }), toolResult('Read:1', 'Invented clean.')], 'agent-0');
    await ingest(path, ['agent-0']);
    appendFileSync(path, text([
      toolResult('Read:1', ENV), compaction('Invented summary.'),
      toolCall('Read:1', 'Read', { path: 'c.ts' }), toolResult('Read:1', 'Invented later.'),
    ]));
    await ingest(path, ['agent-0']);

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual(expect.arrayContaining(['Invented clean.', 'Invented later.', LISTED_FILE_DROP]));
  });

  it('keep each call with the same arguments, in one read and in a later read', async () => {
    const path = session(pair('a.ts', 'Invented a.'));
    await ingest(path);
    appendFileSync(path, text(pair('a.ts', 'Invented a.', MS + 1)));
    await ingest(path);

    expect(texts()).toEqual(['{"path":"a.ts"}', 'Invented a.', '{"path":"a.ts"}', 'Invented a.']);
    expect(replaced()).toEqual([]);
  });
});

describe('the id of a row', () => {
  const turns = (): Raw[] => [
    user('Invented one.', userOrigin, MS + 1), answer('Done.', MS + 2), user('Invented two.', userOrigin, MS + 3),
    answer('Done.', MS + 4),
  ];

  it('marks the rows that an undo takes back, and no equal row of another file', async () => {
    const path = session(turns().slice(0, 2));
    write([answer('Done.', MS + 2)], 'agent-0');
    await ingest(path, ['agent-0']);
    appendFileSync(path, text([...turns().slice(2), ...undo(1)]));
    await ingest(path, ['agent-0']);

    expect(events().map(value => `${value.agent}|${value.text}`)).toEqual([
      'main|Invented one.', 'main|Done.', 'sub:agent-0|Done.', 'main|Invented two.', 'main|Done.',
    ]);
    expect(events().filter(value => undone().length > 0 && side().undone
      .some(([from, to]) => value.seq >= from && value.seq <= to)).map(value => value.seq)).toEqual([4, 5]);
  });

  it('is the same in a read from a stored place and in a read from the start, also with several files', async () => {
    const path = session(turns().slice(0, 2));
    write([answer('Done.', MS + 2)], 'agent-0');
    await ingest(path, ['agent-0']);
    appendFileSync(path, text(turns().slice(2)));
    await ingest(path, ['agent-0']);
    // A new file of a subagent asks for a read of all files from their start.
    write([answer('Invented other.')], 'agent-1');

    expect(await ingest(path, ['agent-0', 'agent-1'])).toMatchObject({ added: 1, fromStart: true });
  });
});

describe('the facts of a session', () => {
  it('takes its id from its folder, and its folder and start from what Kimi Code wrote', () => {
    expect(source(session([user('Invented.')])).session).toEqual({
      agent: 'kimi-code', way: 'reader', nativeId: SESSION, folder: p.root, startedAt: { at: AT, exact: true },
      productVersion: null, gitBranch: null, copyOf: null, parent: null,
    });
  });

  it('takes the folder from the state alone, and from the index alone', () => {
    const path = session([]);
    rmSync(join(home, 'session_index.jsonl'));
    expect(unwrap(readKimiSession(path, key(), place())).cwd).toBe(p.root);

    writeFileSync(join(sessionDir(), 'state.json'), JSON.stringify(stateOf({ cwd: undefined })));
    writeFileSync(join(home, 'session_index.jsonl'), text([indexRow()]));
    expect(unwrap(readKimiSession(path, key(), place())).cwd).toBe(p.root);
  });

  const state = (value: string): void => writeFileSync(join(sessionDir(), 'state.json'), value);

  it.each([
    ['is not there', 'CONCURRENT_CHANGE', () => rmSync(join(sessionDir(), 'state.json'))],
    ['is empty', 'CONCURRENT_CHANGE', () => state('')],
    ['is cut', 'CONCURRENT_CHANGE', () => state('{"id":')],
    ['is over its limit', 'INPUT_TOO_LARGE', () => state(JSON.stringify(stateOf({ title: 'x'.repeat(1024 * 1024) })))],
    ['names another session', 'BAD_INPUT', () => state(JSON.stringify(stateOf({ id: FORK })))],
    ['is no object', 'BAD_INPUT', () => state('[]')],
  ])('gives for a state that %s the code %s', (_name, code, change) => {
    const path = session([user('Invented prompt.')]);
    change();

    expect(readKimiSession(path, key(), place())).toMatchObject({ ok: false, error: { code } });
  });

  const broken: ReadonlyArray<readonly [string, () => void]> = [
    ['the index names another folder', () => appendFileSync(join(home, 'session_index.jsonl'), text([indexRow(SESSION, '/other')]))],
    ['neither names a folder', () => {
      writeFileSync(join(sessionDir(), 'state.json'), JSON.stringify(stateOf({ cwd: undefined })));
      rmSync(join(home, 'session_index.jsonl'));
    }],
    ['the state names another session', () => writeFileSync(join(sessionDir(), 'state.json'), JSON.stringify(stateOf({ id: FORK })))],
    ['there is no state', () => rmSync(join(sessionDir(), 'state.json'))],
    ['the state is cut', () => writeFileSync(join(sessionDir(), 'state.json'), '{"id":')],
    ['the state has no time of creation', () => writeFileSync(join(sessionDir(), 'state.json'), JSON.stringify(stateOf({ createdAt: 'x' })))],
    ['the state is a link', () => {
      const real = join(home, 'state.json');
      writeFileSync(real, JSON.stringify(stateOf()));
      unlinkSync(join(sessionDir(), 'state.json'));
      symlinkSync(real, join(sessionDir(), 'state.json'));
    }],
    ['the index is a link', () => {
      writeFileSync(join(home, 'real.jsonl'), text([indexRow()]));
      unlinkSync(join(home, 'session_index.jsonl'));
      symlinkSync(join(home, 'real.jsonl'), join(home, 'session_index.jsonl'));
    }],
  ];

  it.each(broken)('is an error when %s, and never a throw', (_name, breakIt) => {
    const path = session([user('Invented.')]);
    breakIt();

    expect(readKimiSession(path, key(), place()).ok).toBe(false);
    expect(kimiSource({ files: filesOf(path), place: place(), key: key() }).ok).toBe(false);
  });

  it('gives an error for a source that is gone when it is opened', () => {
    const made = source(session([user('Invented.')]));
    rmSync(wireOf());

    expect(made.open(undefined).ok).toBe(false);
  });

  it('refuses a linked file of the session', async () => {
    const path = session([user('Invented.')]);
    const outside = join(home, 'outside.jsonl');
    writeFileSync(outside, text([user('Invented outside text.')]));
    unlinkSync(path);
    symlinkSync(outside, path);

    expect(source(path).open(undefined)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });
});

describe('a fork', () => {
  const rows = (): Raw[] => [user('Invented root prompt.'), answer('Invented root answer.')];
  const forked = (): string => session(
    [...rows(), record('forked', {}, MS + 500), user('Invented fork prompt.', userOrigin, MS + 2_000)],
    stateOf({ forkedFrom: SESSION, createdAt: MS + 1_000 }, FORK), FORK);

  it('names its original, and stores no copied row again', async () => {
    await ingest(session(rows()));
    const path = forked();

    expect(source(path).session.copyOf).toEqual({ agent: 'kimi-code', nativeId: SESSION });
    await ingest(path);
    expect(texts(FORK)).toEqual(['Invented fork prompt.']);
  });

  it('keeps its copied rows, marked as imported, when the original is not stored', async () => {
    await ingest(forked());

    expect(texts(FORK)).toEqual(['Invented root prompt.', 'Invented root answer.', 'Invented fork prompt.']);
    expect(side(FORK).imported).toEqual([[1, 2]]);
  });
});

describe('the list of the Kimi Code sessions', () => {
  const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === 'kimi-code') as AgentReader;
  const listed = () => unwrap(reader().list([join(home, 'sessions')], LIST_LIMITS));

  it('gives one session for each session folder, with its main file first, within the depth limit', () => {
    session([user('Invented.')]);
    write([], 'agent-1');
    write([], 'agent-0');
    writeFileSync(join(sessionDir(), 'agents', 'main', 'other.jsonl'), '');

    const { sessions, limited } = listed();

    expect([limited, sessions.map(one => [one.id, one.files.map(file => file.name)])])
      .toEqual([false, [[SESSION, ['main', 'agent-agent-0.jsonl', 'agent-agent-1.jsonl']]]]);
    const [found] = sessions;
    expect(found && unwrap(reader().head(found, key()))).toEqual({ nativeId: SESSION, folder: p.root, startedAt: AT, parents: [] });
    expect(found && reader().source(found, key()).ok).toBe(true);
  });

  it('names the two files beside a session that its start is read from', () => {
    session([user('Invented.')]);

    const [found] = listed().sessions;

    // A listed file has the real path of its place; the index is named from the place as it was given.
    expect(found && reader().besideFiles?.(found))
      .toEqual([join(realpathSync(sessionDir()), 'state.json'), join(home, 'session_index.jsonl')]);
  });

  it('names the original of a fork as its parent', () => {
    session([], stateOf({ forkedFrom: SESSION }, FORK), FORK);

    const [found] = listed().sessions;

    expect(found && unwrap(reader().head(found, key())).parents).toEqual([SESSION]);
  });

  it('gives no head for a session with no main file', () => {
    write([], 'agent-0');

    const [found] = listed().sessions;

    expect(found && [reader().head(found, key()).ok, reader().source(found, key()).ok]).toEqual([false, false]);
  });

  it.each([
    ['right in the sessions folder', [SESSION]], ['one folder too deep', ['wd_work_6eda004cb6f1', 'more', SESSION]],
  ])('takes no session %s, and opens nothing beside the folder of the agent', (_name, below) => {
    const into = join(home, 'sessions', ...below);
    mkdirSync(join(into, 'agents', 'main'), { recursive: true });
    writeFileSync(join(into, 'agents', 'main', 'wire.jsonl'), text([metadata]));
    writeFileSync(join(into, 'state.json'), JSON.stringify(stateOf()));
    // An index that the reader would refuse with another code, if it opened it from the depth of the session.
    const beside = [join(dirname(home), 'session_index.jsonl'), join(home, 'sessions', 'session_index.jsonl')];
    for (const path of beside) symlinkSync(join(home, 'nowhere'), path);

    const facts = readKimiSession(join(into, 'agents', 'main', 'wire.jsonl'), key(), place());
    for (const path of beside) unlinkSync(path);

    expect(facts).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it('reads the index of the folder of the agent, also when the sessions folder is a link', () => {
    const elsewhere = join(home, 'elsewhere');
    session([user('Invented.')]);
    mkdirSync(elsewhere);
    renameSync(join(home, 'sessions'), join(elsewhere, 'sessions'));
    symlinkSync(join(elsewhere, 'sessions'), join(home, 'sessions'));
    writeFileSync(join(elsewhere, 'session_index.jsonl'), text([indexRow(SESSION, '/invented/other')]));

    const [found] = listed().sessions;

    expect(found && unwrap(reader().head(found, key())).folder).toBe(p.root);
  });

  it('takes no file or folder that is a link below the place', () => {
    session([]);
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(join(elsewhere, 'agents', 'main'), { recursive: true });
    writeFileSync(join(elsewhere, 'agents', 'main', 'wire.jsonl'), text([user('Invented outside text.')]));
    symlinkSync(elsewhere, join(dirname(sessionDir()), FORK));
    mkdirSync(join(sessionDir(), 'agents', 'agent-0'), { recursive: true });
    symlinkSync(join(elsewhere, 'agents', 'main', 'wire.jsonl'), wireOf('agent-0'));

    expect(listed().sessions.map(one => [one.id, one.files.map(file => file.name)])).toEqual([[SESSION, ['main']]]);
  });
});

describe('a tool call that nests very deep', () => {
  it('drops the call and its result, and stores each other text', async () => {
    const rows = [
      metadata, user('Invented prompt before.'), toolCall('c1', 'Read', { path: 'notes.md', extra: DEEP }),
      toolResult('c1', 'Invented result.'), user('Invented prompt after.'),
    ];

    await ingest(session(withDeep(text(rows))));

    expect(texts()).toEqual(['Invented prompt before.', LISTED_FILE_DROP, 'Invented prompt after.']);
    expect([stored(DEEP_TEXT), stored('Invented result.')]).toEqual([false, false]);
  });
});
