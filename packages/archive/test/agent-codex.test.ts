import { appendFileSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { err, ok, parseAgentKey, parseSrc } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile, SourceOffsets } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linearRunner, running, storedFiles, writtenSince } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { DEEP, DEEP_TEXT, withDeep } from '../../../tests/helpers/deep-value.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { sourceFolder } from '../../../tests/helpers/transcript.js';
import { codexSource, readCodexThread } from '../src/agents/codex.js';
import type { CodexOptions } from '../src/agents/codex.js';
import type { FormRow, FormSource } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { ingestSession } from '../src/agents/ingest.js';
import type { IngestResult } from '../src/agents/ingest.js';
import { openLineFile } from '../src/agents/lines.js';
import { storePath } from '../src/guards.js';
import { MAX_LINE_BYTES } from '../src/parser/source-reader.js';
import type { SourceLine } from '../src/parser/source-reader.js';
import { checkActiveProject } from '../src/project.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { rerunRedaction } from '../src/redact/rerun.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readSource } from '../src/store/sources.js';
import { readState } from '../src/store/state.js';

const CODEX = unwrap(parseAgentKey('codex'));
/** Ids in the form of Codex: the first 48 bits are the time in milliseconds. */
const THREAD = '01a2c23b-2c5c-7af0-8aa7-972114b97c4e';
const PARENT = '01a2c100-0000-7000-8000-000000000001';
const OLD_TURN = '01a2c100-1111-7000-8000-000000000002';
const NEW_TURN = '01a2c23b-3868-7ff2-aade-0f5e134c3191';
const ROLLOUT = '01a2c299-0000-7000-8000-00000000000a';
const SECOND = '01a2c2aa-0000-7000-8000-00000000000b';
const AT = '2026-12-29T09:00:00.000Z';
const MAIN = `rollout-2026-12-29T09-00-00-${THREAD}.jsonl`;
const revertName = (rollout: string): string => `rollout-2026-12-29T09-10-00-${THREAD}_${rollout}.jsonl`;
/** A picture of one point. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const URL = `data:image/png;base64,${PNG}`;
const SUMMARY = 'Invented summary of the earlier turns.';

type Raw = Record<string, unknown>;
type Mode = 'legacy' | 'paginated';

let p: ProjectRef;
let folder: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
  folder = sourceFolder();
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(folder, { recursive: true });
});

const row = (type: string, payload: Raw): Raw => ({ timestamp: AT, type, payload });
const meta = (over: Raw = {}): Raw => row('session_meta', {
  id: THREAD, session_id: THREAD, timestamp: AT, cwd: p.root, originator: 'archive_probe', source: 'vscode',
  history_mode: 'paginated', cli_version: '0.180.0', git: { branch: 'main' }, ...over,
});
const event = (payload: Raw): Raw => row('event_msg', payload);
const response = (payload: Raw): Raw => row('response_item', payload);
const item = (value: Raw): Raw => event({ type: 'item_completed', thread_id: THREAD, turn_id: NEW_TURN, item: value });
const turn = (turnId: string): Raw => event({ type: 'task_started', turn_id: turnId });

/** A prompt in the form of each history mode. The parts are the text parts of one prompt. */
function prompt(mode: Mode, parts: readonly string[], pictures: readonly string[] = []): Raw {
  if (mode === 'legacy') {
    return event({
      type: 'user_message', message: parts.join(''), images: pictures, local_images: [], audio: [], local_audio: [],
      text_elements: [],
    });
  }
  return item({
    type: 'UserMessage', id: '01a2c23b-0000-7000-8000-00000000000f',
    content: [
      ...parts.map(text => ({ type: 'text', text, text_elements: [] })),
      ...pictures.map(image_url => ({ type: 'image', image_url })),
    ],
  });
}

const answer = (mode: Mode, text: string): Raw => (mode === 'legacy'
  ? event({ type: 'agent_message', message: text })
  : item({ type: 'AgentMessage', id: 'msg_2', content: [{ type: 'Text', text }] }));

const call = (callId: string, args: string, name = 'exec_command', over: Raw = {}): Raw => response({
  type: 'function_call', id: `fc_${callId}`, name, arguments: args, call_id: callId,
  internal_chat_message_metadata_passthrough: { turn_id: NEW_TURN }, ...over,
});
const output = (callId: string, value: unknown): Raw =>
  response({ type: 'function_call_output', id: `fco_${callId}`, call_id: callId, output: value });
const command = (cmd: string): string => JSON.stringify({ cmd });
const polling = (sessionId: number, chars = ''): string => JSON.stringify({ session_id: sessionId, chars });

/** One invented session with each kind of row, in the form of a history mode. */
function conversation(mode: Mode): Raw[] {
  const patch = '*** Begin Patch\n*** Add File: notes.txt\n+Invented note line.\n*** End Patch\n';
  return [
    meta({ history_mode: mode }),
    turn(NEW_TURN),
    row('turn_context', { turn_id: NEW_TURN, cwd: p.root }),
    row('world_state', { full: true }),
    response({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Invented developer rule.' }] }),
    response({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Invented house rule: use tabs.' }] }),
    response({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Invented first part.' }] }),
    prompt(mode, ['Invented first part.', 'Invented second part.'], [URL]),
    response({ type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Invented thought.' }] }),
    call('call_ls', command('ls src')),
    output('call_ls', 'index.ts\n'),
    response({ type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_patch', name: 'apply_patch', input: patch }),
    response({ type: 'custom_tool_call_output', call_id: 'call_patch', output: 'Invented patch report.' }),
    mode === 'legacy'
      ? event({ type: 'patch_apply_end', call_id: 'call_patch', success: true, stdout: 'Invented second copy.' })
      : item({ type: 'FileChange', id: 'call_patch', status: 'completed', stdout: 'Invented second copy.' }),
    item({ type: 'CommandExecution', id: 'call_ls', aggregated_output: 'Invented second copy.' }),
    response({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Invented answer one.' }] }),
    answer(mode, 'Invented answer one.'),
    event({ type: 'token_count', info: null }),
    row('compacted', { message: SUMMARY, replacement_history: [{ type: 'message', content: [{ text: 'Invented copy.' }] }] }),
    response({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: SUMMARY }] }),
    response({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<subagent_notification>Invented report.' }] }),
    event({ type: 'task_complete', turn_id: NEW_TURN }),
  ];
}

/** The rows of a paginated file have their number. */
const numbered = (rows: readonly Raw[], from = 0): Raw[] => rows.map((value, at) => ({ ordinal: from + at, ...value }));
const text = (rows: readonly Raw[]): string => rows.map(value => `${JSON.stringify(value)}\n`).join('');

function write(name: string, rows: readonly Raw[] | string): string {
  const path = join(folder, name);
  writeFileSync(path, typeof rows === 'string' ? rows : text(rows));
  return path;
}

function writeZst(name: string, rows: readonly Raw[] | string): string {
  const path = join(folder, `${name}.zst`);
  writeFileSync(path, zstdCompressSync(Buffer.from(typeof rows === 'string' ? rows : text(rows))));
  return path;
}

const key = (): Buffer => Buffer.from(unwrap(readState(p)).hmac_key, 'hex');
const source = (files: readonly string[], over: Partial<CodexOptions> = {}): FormSource =>
  unwrap(codexSource({ files, key: key(), ...over }));

async function ingest(files: readonly string[], over: Partial<CodexOptions> = {}): Promise<IngestResult> {
  return unwrap(await ingestSession(p, source(files, over), { runner: linearRunner }));
}

/** All rows of one read, with the count of its chunks. */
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

const rowsOf = (rows: readonly Raw[]): FormRow[] => read(source([write(MAIN, rows)])).rows;

/** The type and the text of each row, as far as a row has them. */
const told = (rows: readonly FormRow[]): string[] => rows.map(value => [
  value.type, value.type === 'tool_call' || value.type === 'tool_result' ? value.callId : '',
  'text' in value ? value.text : value.type === 'dropped' ? value.what : value.type === 'unknown' ? value.name : '',
].join('|'));

const idOf = (): SessionId => unwrap(sessionIdFor('reader', CODEX, THREAD));
const events = (): readonly ArchiveEvent[] => storedEvents(p, idOf());
const texts = (): string[] => events().map(value => value.text);
const paths = () => unwrap(pathsForHeader(unwrap(findHeader(p, idOf()))));
const offsets = (): SourceOffsets => unwrap(readSource(p, paths())) as SourceOffsets;

function side(): SideFile {
  const record = unwrap(readSideFile(p, paths()));
  if (record.state !== 'known') throw new Error(`side file is ${record.state}`);
  return record.side;
}

/** The marks of the stored prompts, in the order of the prompts. */
const marks = (): string[] => side().prompts.map(([, , mark]) => mark);
const stored = (needle: string): boolean => readdirSync(p.root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .some(entry => readFileSync(join(entry.parentPath, entry.name)).includes(needle));

describe('the rows of a session file', () => {
  const expected = [
    'prompt||Invented first part.Invented second part.', 'dropped||picture', 'dropped||reasoning',
    'tool_call|call_ls|', 'tool_result|call_ls|index.ts\n', 'tool_call|call_patch|',
    'tool_result|call_patch|Invented patch report.', 'answer||Invented answer one.', `summary||${SUMMARY}`,
  ];

  it.each(['legacy', 'paginated'] as const)('takes each invented text one time from a %s file', mode => {
    expect(told(rowsOf(conversation(mode)))).toEqual(expected);
  });

  it('gives a prompt, an answer and a summary no native id, and a tool row its call id', () => {
    const rows = rowsOf(conversation('paginated'));

    expect(rows.filter(value => 'text' in value && value.type !== 'tool_result').map(value => value.nativeId))
      .toEqual(['', '', '']);
    expect(rows.flatMap(value => (value.type === 'tool_call' || value.type === 'tool_result' ? [value.nativeId] : [])))
      .toEqual(['call_ls', 'call_ls', 'call_patch', 'call_patch']);
    expect(rows.map(value => value.sub)).toEqual(rows.map(() => null));
  });

  it('gives a call its arguments as Codex stored them, with the use that the table reads', () => {
    const calls = rowsOf(conversation('legacy')).filter(value => value.type === 'tool_call');

    expect(calls[0]).toMatchObject({ tool: 'exec_command', input: command('ls src'), use: { class: 'shell' } });
    expect(calls[1]).toMatchObject({ tool: 'apply_patch', use: { class: 'write', paths: ['notes.txt'] } });
  });

  it('names a tool of a group with its group, so that no table of another tool reads it', () => {
    const rows = rowsOf([meta(), call('c1', command('ls'), 'exec_command', { namespace: 'mcp__desk' })]);

    expect(rows[0]).toMatchObject({ tool: 'mcp__desk.exec_command', use: { class: 'unknown' } });
  });

  it('takes the text parts and the pictures of a result, and never the bytes of a picture', () => {
    const value = [
      { type: 'input_text', text: 'Invented first.' }, { type: 'input_image', image_url: URL },
      { type: 'input_text', text: 'Invented second.' },
    ];

    expect(told(rowsOf([meta(), call('c1', '{}', 'view_image'), output('c1', value)])))
      .toEqual(['tool_call|c1|', 'tool_result|c1|Invented first.Invented second.', 'dropped||picture']);
  });

  it('takes no prompt from a row that reports on a subagent', () => {
    const report = '<subagent_notification>\n{"status":"completed"}\n</subagent_notification>';

    expect(rowsOf([meta({ history_mode: 'legacy' }), prompt('legacy', [report])])).toEqual([]);
  });

  it('gives an unknown row with the name of its type, never with its content', () => {
    const rows = rowsOf([
      meta(), row('invented_row', { text: 'opaque one' }), event({ type: 'thread_rolled_back', num_turns: 1 }),
      response({ type: 'invented_item', text: 'opaque two' }), item({ type: 'InventedItem', text: 'opaque three' }),
    ]);

    expect(told(rows)).toEqual([
      'unknown||invented_row', 'unknown||event_msg.thread_rolled_back', 'unknown||response_item.invented_item',
      'unknown||item.InventedItem',
    ]);
    expect(JSON.stringify(rows)).not.toContain('opaque');
  });

  it('counts a damaged row and goes on', () => {
    const rows = read(source([write(MAIN, `${text([meta()])}{"opaque\n[1]\n${text([prompt('paginated', ['Use tabs.'])])}`)])).rows;

    expect(told(rows)).toEqual(['unknown||damaged', 'unknown||damaged', 'prompt||Use tabs.']);
  });

  it('counts a call or a prompt whose fields have another form as damaged', () => {
    const rows = rowsOf([
      meta({ history_mode: 'legacy' }), response({ type: 'function_call', name: 'exec_command' }),
      response({ type: 'function_call_output', output: 'opaque' }), event({ type: 'user_message', message: 7 }),
    ]);

    expect(told(rows)).toEqual(['unknown||damaged', 'unknown||damaged', 'unknown||damaged']);
  });

  it('leaves a last line with no end for a later read', async () => {
    const path = write(MAIN, `${text([meta(), prompt('paginated', ['Use tabs.'])])}${JSON.stringify(answer('paginated', 'Done.'))}`);
    await ingest([path]);
    expect(texts()).toEqual(['Use tabs.']);

    appendFileSync(path, '\n');
    expect(await ingest([path])).toMatchObject({ added: 1, fromStart: false });
    expect(texts()).toEqual(['Use tabs.', 'Done.']);
  });
});

describe('the context of the editor in a prompt', () => {
  const VALUE = '4821-0093';
  const REQUEST = 'Invented request about the shop.';
  const TABS = '\n## Open tabs:\n- notes.txt: notes.txt\n';
  const RANGE = '\n## Active selection range:\n- Line 1, Column 1 to Line 4, Column 1\n';
  const SELECTION = '\n## Active selection of the file:\n';
  /** Selected text that holds each heading of the context itself. */
  const HEADINGS = [
    `CARD_PIN=${VALUE}`, '## Open tabs:', `- A=${VALUE}`, '## My request for Codex:', `B=${VALUE}`,
    '## Active file: notes.txt', '', '## Active selection of the file:', `C=${VALUE}`, '',
  ].join('\n');
  const start = (file: string | undefined): string =>
    `# Context from my IDE setup:\n${file === undefined ? '' : `\n## Active file: ${file}\n`}`;
  /** A message in the form that Codex gives it: the parts of the editor, then what the person typed. */
  const withEditor = (file: string | undefined, selected: string, typed = REQUEST): string =>
    `${start(file)}${RANGE}${SELECTION}${selected}${TABS}\n## My request for Codex:\n${typed}`;
  const dropped = (file: string | undefined): string =>
    `${start(file)}${RANGE}${SELECTION}${LISTED_FILE_DROP}\n## My request for Codex:\n${REQUEST}`;

  describe.each(['legacy', 'paginated'] as const)('of a %s file', mode => {
    const said = async (message: string): Promise<readonly string[]> => {
      await ingest([write(MAIN, [meta({ history_mode: mode }), prompt(mode, [message])])]);
      return texts();
    };

    it.each(['.env', '/invented/shop/.env'])('drops the selected text of the listed file %s, not the request', async file => {
      expect(await said(withEditor(file, HEADINGS))).toEqual([dropped(file)]);
      expect(stored(VALUE)).toBe(false);
    });

    it('drops a selection that names no file', async () => {
      expect(await said(withEditor(undefined, HEADINGS))).toEqual([dropped(undefined)]);
      expect(stored(VALUE)).toBe(false);
    });

    it('keeps the selected text of another file, also one that quotes a listed file', async () => {
      const selected = `Invented line.\n## Active file: .env\n${SELECTION}Invented quoted line.\n`;

      expect(await said(withEditor('notes.txt', selected))).toEqual([withEditor('notes.txt', selected)]);
    });

    it.each([
      ['a message that quotes the headings in its middle',
        `Why does the log show this?\n${withEditor('.env', 'Invented quoted line.\n')}`],
      ['a request that quotes the heading of a selection',
        `${start('.env')}${TABS}\n## My request for Codex:\nExplain this.${SELECTION}Invented quoted line.\n`],
    ])('does not change %s', async (_name, message) => {
      expect(await said(message)).toEqual([message]);
    });
  });
});

describe('the session of a thread', () => {
  it('has the id of the thread, never the session id, which a subagent has from its parent', () => {
    const path = write(MAIN, [meta({ session_id: PARENT, parent_thread_id: PARENT })]);

    expect(source([path]).session).toMatchObject({
      agent: 'codex', way: 'reader', nativeId: THREAD, folder: p.root, productVersion: '0.180.0', gitBranch: 'main',
      startedAt: { at: AT, exact: true }, copyOf: null, parent: PARENT,
    });
  });

  const spawned = { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } };

  it.each([
    ['its first row', { parent_thread_id: PARENT }, PARENT],
    ['its source, with no field of its own', { source: spawned }, PARENT],
    ['its first row before its source', { parent_thread_id: OLD_TURN, source: spawned }, OLD_TURN],
    ['no row, for a thread that no other one started', { source: 'cli' }, null],
    ['no row, for a parent id that is no text', { parent_thread_id: 7 }, null],
  ])('gives the parent of a subagent from %s', (_name, over, parent) => {
    expect(source([write(MAIN, [meta(over)])]).session.parent).toBe(parent);
  });

  it('gives the facts of its first row, so that the caller can test the folder before it reads more', () => {
    const path = write(MAIN, [meta({ cwd: '/invented/other/project' }), prompt('paginated', ['Use tabs.'])]);

    expect(unwrap(readCodexThread(path, key()))).toMatchObject({ nativeId: THREAD, cwd: '/invented/other/project' });
    expect(unwrap(readCodexThread(writeZst('other', [meta()]), key()))).toMatchObject({ nativeId: THREAD });
  });

  it.each([
    ['another row', () => [row('turn_context', {})]],
    ['no thread id', () => [meta({ id: 7 })]],
    ['no folder', () => [meta({ cwd: undefined })]],
    ['no row', () => []],
  ])('refuses a file whose first row is %s', (_name, rows) => {
    expect(codexSource({ files: [write(MAIN, rows())], key: key() })).toEqual(err('BAD_INPUT'));
  });

  it('refuses files of two threads, and two first files of one thread', () => {
    const main = write(MAIN, [meta()]);
    const other = write('rollout-other.jsonl', [meta({ id: PARENT })]);
    const again = write('rollout-again.jsonl', [meta()]);

    expect(codexSource({ files: [main, other], key: key() })).toEqual(err('BAD_INPUT'));
    expect(codexSource({ files: [main, again], key: key() })).toEqual(err('BAD_INPUT'));
    expect(codexSource({ files: [], key: key() })).toEqual(err('BAD_INPUT'));
  });

  it('keeps the folder of the session for the rule for secret files', async () => {
    const path = write(MAIN, [meta({ cwd: '/invented/home/.docker' }), call('c1', command('cat config.json')), output('c1', 'opaque')]);
    await ingest([path]);

    expect(texts()[1]).toBe(LISTED_FILE_DROP);
  });
});

describe('the mark of a prompt', () => {
  const two = [prompt('paginated', ['Invented one.']), prompt('paginated', ['Invented two.'])];

  it.each([
    ['cli', { source: 'cli' }], ['vscode', { source: 'vscode' }], ['an unknown source', { source: 'invented' }],
    ['no source', { source: undefined }],
  ])('is first and then later for %s, and never typed', async (_name, over) => {
    await ingest([write(MAIN, [meta(over), ...two])]);

    expect(marks()).toEqual(['first', 'later']);
    expect(events().map(value => value.kind)).toEqual(['system', 'system']);
  });

  it.each([
    ['codex exec', { source: 'exec', thread_source: 'user' }],
    ['a subagent with a parent', { parent_thread_id: PARENT }],
    ['a subagent by its source', { source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } } }],
  ])('is no for %s, and the prompt is stored as system', async (_name, over) => {
    await ingest([write(MAIN, [meta(over), ...two])]);

    expect(marks()).toEqual(['no', 'no']);
    expect(events().map(value => value.kind)).toEqual(['system', 'system']);
  });

  it('stays later for a new prompt in a later read', async () => {
    const path = write(MAIN, [meta(), two[0] as Raw]);
    await ingest([path]);
    appendFileSync(path, text([two[1] as Raw]));

    expect(await ingest([path])).toMatchObject({ added: 1, fromStart: false });
    expect(marks()).toEqual(['first', 'later']);
  });

  it('is first for the first prompt that comes in a later read', async () => {
    const path = write(MAIN, [meta(), call('c1', command('ls')), output('c1', 'index.ts')]);
    await ingest([path]);
    appendFileSync(path, text([two[0] as Raw]));
    await ingest([path]);

    expect(marks()).toEqual(['first']);
  });
});

describe('a session that is read again', () => {
  it('adds no event for a second read, and none after legacy rows became paginated rows', async () => {
    const path = write(MAIN, conversation('legacy'));
    const first = await ingest([path]);
    const before = texts();
    expect(first.added).toBe(before.length);

    expect(await ingest([path])).toMatchObject({ added: 0, fromStart: false });
    write(MAIN, numbered(conversation('paginated')));
    expect(await ingest([path])).toMatchObject({ added: 0, fromStart: true });
    expect(texts()).toEqual(before);
  });

  it('stores two equal prompts two times over two reads, and a full read over many chunks adds none', async () => {
    const yes = prompt('paginated', ['yes']);
    const path = write(MAIN, [meta(), yes]);
    await ingest([path]);
    appendFileSync(path, text([yes]));
    await ingest([path]);
    expect(texts()).toEqual(['yes', 'yes']);

    unlinkSync(storePath(p, paths().source));
    expect(await ingest([path], { maxBytes: 1 })).toMatchObject({ added: 0, fromStart: true });
    expect(texts()).toEqual(['yes', 'yes']);
  });

  it('gives the same rows in chunks as in one read', () => {
    const path = write(MAIN, conversation('paginated'));
    const whole = read(source([path]));
    const parts = read(source([path], { maxBytes: 1 }));

    expect(parts.chunks).toBeGreaterThan(5);
    expect(parts.rows).toEqual(whole.rows);
  });

  it('stops when the file is rewritten between two chunks', () => {
    const path = write(MAIN, [meta(), prompt('paginated', ['Invented one.']), prompt('paginated', ['Invented two.'])]);
    const opened = unwrap(source([path], { maxBytes: 1 }).open(undefined));
    unwrap(opened.next());
    unwrap(opened.next());
    write(MAIN, [meta({ cwd: '/invented' }), prompt('paginated', ['Invented other.'])]);

    expect(opened.next()).toEqual(err('CONCURRENT_CHANGE'));
  });
});

describe('a compressed file', () => {
  const rows = () => [meta(), prompt('paginated', ['Use tabs.']), answer('paginated', 'Done.')];
  const main = (): SourceOffsets['files'][string] => offsets().files['main'] as SourceOffsets['files'][string];

  it('adds no event, holds plain bytes in the offsets and is not read again with no change', async () => {
    const plain = write(MAIN, rows());
    await ingest([plain]);
    const before = main();
    const path = writeZst(MAIN, rows());
    const moved = new Date('2026-12-30T00:00:00.000Z');
    utimesSync(path, moved, moved);

    expect(await ingest([path])).toMatchObject({ added: 0, fromStart: false });

    const size = Buffer.byteLength(text(rows()));
    expect(main()).toMatchObject({
      offset: size, size, mtime_ms: statSync(path).mtimeMs,
      head_fingerprint: before.head_fingerprint, tail_fingerprint: before.tail_fingerprint,
    });
    expect(parseSrc(offsets()).ok).toBe(true);
    // With the same time of the file, its rows are not read again: these bytes would not decompress.
    const reader = source([path]);
    writeFileSync(path, 'no compressed data');
    utimesSync(path, moved, moved);
    expect(read(reader, offsets())).toMatchObject({ rows: [], fromStart: false });
  });

  it('gives only the new rows after it grew, and reads from the start after it was rewritten', async () => {
    const path = writeZst(MAIN, rows());
    await ingest([path]);
    writeZst(MAIN, [...rows(), prompt('paginated', ['Use spaces.'])]);
    utimesSync(path, new Date(1_000), new Date(1_000));
    expect(await ingest([path])).toMatchObject({ added: 1, fromStart: false });

    writeZst(MAIN, [meta({ cwd: '/invented' }), prompt('paginated', ['Invented other.'])]);
    utimesSync(path, new Date(2_000), new Date(2_000));
    expect(await ingest([path])).toMatchObject({ added: 1, fromStart: true });
  });

  it('is decompressed one time for all chunks, and holds no time before the last one', () => {
    const path = writeZst(MAIN, rows());
    const opened = unwrap(source([path], { maxBytes: 1 }).open(undefined));
    const first = unwrap(opened.next());
    writeFileSync(path, 'no compressed data');
    const later = [unwrap(opened.next()), unwrap(opened.next())];

    expect(first.files['main']).toMatchObject({ mtime_ms: 0, offset: first.files['main']?.size });
    expect(later.flatMap(chunk => told(chunk.rows))).toEqual(['prompt||Use tabs.', 'answer||Done.']);
  });

  it('holds its plain bytes only until its last line was read', () => {
    const lines: string[] = [];
    const take = () => ok((line: SourceLine) => {
      lines.push(line.bytes.toString('utf8'));
      return ok(true);
    });
    const file = openLineFile(writeZst('two.jsonl', 'one\n'), key(), 'main');
    unwrap(file.read(undefined, 1_000, take));
    writeZst('two.jsonl', 'two\n');
    unwrap(file.read(undefined, 1_000, take));

    expect(lines).toEqual(['one', 'two']);
  });

  it('goes on after a plain file that was not read to its end, also when the compressed file has its time', () => {
    const when = new Date('2026-12-30T00:00:00.000Z');
    const lines: string[] = [];
    const take = () => ok((line: SourceLine) => {
      lines.push(line.bytes.toString('utf8'));
      return ok(true);
    });
    const plain = write('two.jsonl', 'one\ntwo\n');
    utimesSync(plain, when, when);
    const first = unwrap(openLineFile(plain, key(), 'main').read(undefined, 1, take));
    const path = writeZst('two.jsonl', 'one\ntwo\n');
    utimesSync(path, when, when);
    unwrap(openLineFile(path, key(), 'main').read(first.offsets, 1_000, take));

    expect(lines).toEqual(['one', 'two']);
  });

  it('is refused if its plain bytes are over the limit, or if it does not decompress', () => {
    const path = writeZst('big', 'x\n'.repeat(1_000));
    const bad = write('bad.jsonl.zst', 'no compressed data');
    const whole = (file: string, limit: number) => openLineFile(file, key(), 'main', limit)
      .read(undefined, 1_000, () => ok(() => ok(true)));

    expect(whole(path, 100)).toEqual(err('INPUT_TOO_LARGE'));
    expect(whole(bad, 100)).toEqual(err('IO_ERROR'));
    expect(whole(path, 1 << 20).ok).toBe(true);
  });

  it('is refused if the frame is complete and its checksum is wrong', () => {
    const frame = zstdCompressSync(Buffer.from('one\ntwo\n'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
    frame.writeUInt8(frame.readUInt8(frame.length - 1) ^ 0xff, frame.length - 1);
    const path = join(folder, 'wrong.jsonl.zst');
    writeFileSync(path, frame);

    expect(openLineFile(path, key(), 'main').read(undefined, 1_000, () => ok(() => ok(true)))).toEqual(err('IO_ERROR'));
  });

  it('gives the lines that are complete in a frame that has no end', () => {
    const full = zstdCompressSync(Buffer.from('one\ntwo\n'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
    const path = join(folder, 'cut.jsonl.zst');
    writeFileSync(path, full.subarray(0, full.length - 4));
    const lines: string[] = [];
    unwrap(openLineFile(path, key(), 'main').read(undefined, 1_000, () => ok(line => {
      lines.push(line.bytes.toString('utf8'));
      return ok(true);
    })));

    expect(lines).toEqual(['one', 'two']);
  });
});

describe('a thread that was reverted', () => {
  const base = (end: number) => ({ thread_id: THREAD, end_ordinal_exclusive: end, end_byte_offset: 0 });
  const main = () => numbered([
    meta(), prompt('paginated', ['Invented kept.']), prompt('paginated', ['Invented taken back.']),
    answer('paginated', 'Invented answer to it.'),
  ]);
  const next = (end: number, said: string, over: Raw = {}) =>
    numbered([meta({ history_base: base(end), ...over }), prompt('paginated', [said])], end);
  const undone = (): string[] => {
    const marked = side().undone.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, at) => from + at));
    return events().filter(value => marked.includes(value.seq)).map(value => value.text);
  };

  it('marks the later rows of the old file as undone, keeps their text and stores both files as main', async () => {
    const first = write(MAIN, main());
    await ingest([first]);
    const revert = write(revertName(ROLLOUT), next(2, 'Invented new.'));

    expect(await ingest([revert, first])).toMatchObject({ added: 1, fromStart: true });

    expect(texts()).toEqual(['Invented kept.', 'Invented taken back.', 'Invented answer to it.', 'Invented new.']);
    expect(undone()).toEqual(['Invented taken back.', 'Invented answer to it.']);
    expect(events().map(value => value.agent)).toEqual(['main', 'main', 'main', 'main']);
    expect(Object.keys(offsets().files).sort()).toEqual([`agent-${ROLLOUT}.jsonl`, 'main']);
    expect(parseSrc(offsets()).ok).toBe(true);
    expect(await ingest([first, revert])).toMatchObject({ added: 0, fromStart: false });
    appendFileSync(revert, text(numbered([prompt('paginated', ['Invented after.'])], 4)));
    expect(await ingest([first, revert])).toMatchObject({ added: 1, fromStart: false });
    expect(undone()).toEqual(['Invented taken back.', 'Invented answer to it.']);
  });

  it('keeps the rows of an earlier revert file that are before the place of a later revert', async () => {
    const first = write(MAIN, main());
    const earlier = write(revertName(ROLLOUT), numbered(
      [meta({ history_base: base(2) }), prompt('paginated', ['Invented second try.']), prompt('paginated', ['Invented lost.'])], 2,
    ));
    const later = write(revertName(SECOND), next(4, 'Invented third try.', { timestamp: '2026-12-29T09:20:00.000Z' }));

    await ingest([later, first, earlier]);

    expect(undone()).toEqual(['Invented taken back.', 'Invented answer to it.', 'Invented lost.']);
  });

  it('holds the plain bytes of only the first compressed file after it tested each file for a rewrite', async () => {
    const start = numbered([meta(), prompt('paginated', ['Invented kept.'])]);
    const later = next(2, 'Invented new.');
    const first = writeZst(MAIN, start);
    const revert = writeZst(revertName(ROLLOUT), later);
    await ingest([first, revert]);
    // A new row in the first file, and a new time of each file, so that the test for a rewrite decompresses both.
    writeZst(MAIN, [...start, ...numbered([prompt('paginated', ['Invented late.'])], 2)]);
    for (const path of [first, revert]) utimesSync(path, new Date(1_000), new Date(1_000));
    const opened = unwrap(source([first, revert]).open(offsets()));
    writeFileSync(first, 'no compressed data');
    writeZst(revertName(ROLLOUT), [...later, ...numbered([prompt('paginated', ['Invented after.'])], 4)]);

    // The first file is read from its held bytes. The second one is decompressed again.
    expect(told(unwrap(opened.next()).rows)).toEqual(['prompt||Invented late.', 'prompt||Invented after.']);
  });

  it('takes a file whose base is another thread as the first file', () => {
    const path = write(MAIN, [meta({ history_base: { thread_id: PARENT, end_ordinal_exclusive: 3 } })]);

    expect(Object.keys(unwrap(unwrap(source([path]).open(undefined)).next()).files)).toEqual(['main']);
  });
});

describe('a copy of another thread', () => {
  const forked = () => [
    meta({ forked_from_id: PARENT }),
    turn(OLD_TURN), prompt('legacy', ['Invented copied prompt.']), answer('legacy', 'Invented copied answer.'),
    call('c1', command('ls'), 'exec_command', { internal_chat_message_metadata_passthrough: { turn_id: OLD_TURN } }),
    turn(NEW_TURN), prompt('legacy', ['Invented own prompt.']),
  ].map(value => (value.type === 'session_meta' ? meta({ forked_from_id: PARENT, history_mode: 'legacy' }) : value));
  const imported = (rows: readonly FormRow[]) => rows.map(value => ('imported' in value ? value.imported : null));

  it('names the original, and marks as imported only the rows of a turn that is older than the thread', () => {
    const from = source([write(MAIN, forked())]);

    expect(from.session.copyOf).toEqual({ agent: 'codex', nativeId: PARENT });
    expect(imported(read(from).rows)).toEqual([true, true, true, false]);
  });

  it('adds a new prompt of a fork that was stored before its original, also in a read from the start', async () => {
    const yes = (turnId: string): Raw[] => [turn(turnId), prompt('legacy', ['yes'])];
    const fork = (version: string, ...more: Raw[]): Raw[] => [
      meta({ forked_from_id: PARENT, history_mode: 'legacy', cli_version: version }), ...yes(OLD_TURN), ...yes(NEW_TURN), ...more,
    ];
    const path = write(MAIN, fork('0.180.0'));
    await ingest([path]);
    const original = [meta({ id: PARENT, session_id: PARENT, history_mode: 'legacy' }), ...yes(OLD_TURN)];
    await ingest([write(`rollout-2026-12-29T08-00-00-${PARENT}.jsonl`, original)]);

    // The first row is another one now, so the file is read from its start.
    write(MAIN, fork('0.181.0', prompt('legacy', ['yes'])));
    expect(await ingest([path])).toMatchObject({ added: 1, fromStart: true });
    write(MAIN, fork('0.182.0', prompt('legacy', ['yes'])));
    expect(await ingest([path])).toMatchObject({ added: 0, fromStart: true });

    expect(texts()).toEqual(['yes', 'yes', 'yes']);
    expect(side().imported).toEqual([[1, 1]]);
  });

  it('marks the rows of an imported turn, and no row of an ordinary thread', () => {
    const rows = [meta({ history_mode: 'legacy' }), turn('external-import-turn-1'), prompt('legacy', ['Invented imported.'])];

    expect(imported(rowsOf(rows))).toEqual([true]);
    expect(imported(rowsOf(conversation('paginated'))).every(value => value === false)).toBe(true);
  });
});

describe('the store of a session', () => {
  it('holds no bytes of a picture and no thought', async () => {
    await ingest([write(MAIN, conversation('paginated'))]);

    expect(stored(PNG)).toBe(false);
    expect(stored('Invented thought')).toBe(false);
    expect(stored('Invented second copy')).toBe(false);
    expect(side().dropped).toMatchObject({ pictures: 1, reasoning: 1 });
    expect(side().unknown).toEqual([]);
  });

  it('counts a line that is too long, stores the row after it and counts it one time', async () => {
    const long = 'x'.repeat(MAX_LINE_BYTES + 1);
    const path = write(MAIN, `${text([meta()])}${long}\n${text([prompt('paginated', ['Use tabs.'])])}`);
    await ingest([path]);

    expect(texts()).toEqual(['Use tabs.']);
    expect(offsets().oversize_entries).toBe(1);
    expect(await ingest([path])).toMatchObject({ added: 0, fromStart: false });
    expect(offsets().oversize_entries).toBe(1);
  });

  it('drops the later output of a command that read a listed file', async () => {
    const path = write(MAIN, [
      meta(), call('c1', command('cat .env')), output('c1', running(18429)),
      call('c2', polling(18429), 'write_stdin'), output('c2', 'opaque late text'),
    ]);
    await ingest([path]);

    expect(texts()[3]).toBe(LISTED_FILE_DROP);
    expect(stored('opaque late text')).toBe(false);
  });

  it.each(['text(load("a"))', 'text((await tools.write_stdin({session_id: 7})).output)'])(
    'drops each output of a script that brings back earlier output: %s', async code => {
      const script = (callId: string, source: string): Raw =>
        response({ type: 'custom_tool_call', id: `ctc_${callId}`, call_id: callId, name: 'exec', input: source });
      const printed = (callId: string, value: string): Raw =>
        response({ type: 'custom_tool_call_output', call_id: callId, output: value });
      // A `notify` call of the script gives one more output with the id of the same call.
      const rows = [meta(), script('c1', code), printed('c1', 'opaque first text'), printed('c1', 'opaque second text')];
      const path = write(MAIN, rows);
      await ingest([path]);
      appendFileSync(path, text([
        printed('c1', 'opaque third text'), script('c2', 'text("done")'), printed('c2', 'Invented kept text.'),
      ]));
      await ingest([path]);

      expect(['first', 'second', 'third'].map(at => stored(`opaque ${at} text`))).toEqual([false, false, false]);
      expect(events().filter(value => value.kind === 'tool_result').map(value => value.text).at(-1))
        .toBe('Invented kept text.');
    });

  it('stores a shell call with very deep arguments as dropped, and the rows after it', async () => {
    const deep = `{"cmd":"ls","x":${'['.repeat(100_000)}${']'.repeat(100_000)}}`;
    const path = write(MAIN, [meta(), call('c1', deep), output('c1', 'opaque output'), prompt('paginated', ['Use tabs.'])]);
    await ingest([path]);

    expect(texts()).toEqual(['{"paths":[],"commands":["ls"]}', LISTED_FILE_DROP, 'Use tabs.']);
    expect(stored('opaque output')).toBe(false);
  });

  it('counts a tool result that is too deep to store, and stores the row after it', async () => {
    // The test can not write such a value with `JSON.stringify`, so it puts the value into the line as text.
    const nested = `${'['.repeat(10_000)}${']'.repeat(10_000)}`;
    const deep = text([output('c1', { value: 'DEEP' })]).replace('"DEEP"', () => nested);
    const path = write(MAIN, [
      text([meta(), call('c1', command('ls'))]), deep, text([prompt('paginated', ['Use tabs.'])]),
    ].join(''));
    await ingest([path]);

    expect(texts()).toEqual([command('ls'), 'Use tabs.']);
    expect(side().unknown).toMatchObject([{ type: 'unwritable-input', count: 1 }]);
  });

  it.each(['wait', 'multi_agent_v1.wait_agent', 'multi_agent_v1.close_agent', 'multi_agent_v1.resume_agent'])(
    'drops the result of %s, whose later output no argument binds to a command', async name => {
      const [namespace, tool] = name.includes('.') ? name.split('.') : [undefined, name];
      const path = write(MAIN, [
        meta(), call('c1', '{"ids":["a"]}', tool, namespace === undefined ? {} : { namespace }),
        output('c1', 'opaque late text'),
      ]);
      await ingest([path]);

      expect(texts()[1]).toBe(LISTED_FILE_DROP);
    },
  );

  /** A rerun with the source of the thread, for a session that an older tool table judged. */
  async function rerun(path: string) {
    writeFileSync(storePath(p, paths().side), `${JSON.stringify({ ...side(), tools: '0' })}\n`);
    return unwrap(await rerunRedaction(p, {
      makeRunner: () => ({ redact: (value, cap) => linearRunner.redact(value, cap), close: () => undefined, spent: () => false }),
      formSources: () => codexSource({ files: [path], key: key() }),
    }));
  }

  it('gives a rerun the same rows as the ingest, so it judges by the source', async () => {
    const long = `echo ${'a '.repeat(1_200)}`;
    const path = write(MAIN, [
      meta(), prompt('paginated', ['Use tabs.']), call('c1', command(long)), output('c1', 'the stored text'),
    ]);
    await ingest([path]);

    const report = await rerun(path);

    // With no source, the cut call is counted as not judged.
    expect(report).not.toHaveProperty('cut');
    expect(report.sourceMode).toBe('source');
    expect(texts()[2]).toBe('the stored text');
  });

  const DOCKER_FOLDER = '/invented/home/.docker';
  const turnContext = (cwd: string): Raw => row('turn_context', { turn_id: NEW_TURN, cwd });
  const readConfig = (callId: string, value: string): Raw[] =>
    [call(callId, command('cat config.json')), output(callId, value)];
  /** The stored texts of the results, in their order. */
  const results = (): string[] => events().filter(value => value.kind === 'tool_result').map(value => value.text);

  it.each([{}, { maxBytes: 1 }])('judges a call by the folder of its latest turn, in chunks of %j', async over => {
    const inFolder = JSON.stringify({ cmd: 'cat config.json', workdir: DOCKER_FOLDER });
    const path = write(MAIN, [
      meta(), turnContext(DOCKER_FOLDER), ...readConfig('c1', 'first text'),
      turnContext(p.root), ...readConfig('c2', 'second text'),
      call('c3', inFolder), output('c3', 'third text'),
    ]);
    await ingest([path], over);

    expect(results()).toEqual([LISTED_FILE_DROP, 'second text', LISTED_FILE_DROP]);
  });

  it.each([['plain', write], ['compressed', writeZst]] as const)(
    'keeps the folder of the turn in a %s file that is read from its middle', async (_name, put) => {
      const start = [meta(), turnContext(p.root), turnContext(DOCKER_FOLDER), prompt('paginated', ['Use tabs.'])];
      await ingest([put(MAIN, start)]);
      const path = put(MAIN, [...start, ...readConfig('c1', 'first text')]);
      utimesSync(path, new Date(1_000), new Date(1_000));

      expect(await ingest([path])).toMatchObject({ fromStart: false });
      expect(results()).toEqual([LISTED_FILE_DROP]);
    },
  );

  it('judges by the folder of the turn also in a rerun with the source', async () => {
    const rows = (cwd: string) => [meta(), turnContext(cwd), ...readConfig('c1', 'opaque text')];
    const path = write(MAIN, rows(p.root));
    await ingest([path]);
    expect(results()).toEqual(['opaque text']);
    write(MAIN, rows(DOCKER_FOLDER));

    await rerun(path);

    expect(results()).toEqual([LISTED_FILE_DROP]);
  });
});

describe('a read from the start of a session that did not change', () => {
  /** The Codex reader, with a read from the start. */
  const whole = async (path: string): Promise<IngestResult> => {
    const reader = source([path]);
    const again: FormSource = { session: reader.session, reader: reader.reader, open: () => reader.open(undefined) };
    return unwrap(await ingestSession(p, again, { runner: linearRunner }));
  };

  it.each(['legacy', 'paginated'] as const)('writes no file for a %s session', async mode => {
    const path = write(MAIN, conversation(mode));
    const { sessionId } = await ingest([path]);
    const before = storedFiles(p, sessionId);

    const result = await whole(path);

    expect(result).toMatchObject({ outcome: 'done', added: 0, fromStart: true });
    expect(writtenSince(p, sessionId, before)).toEqual([]);
  });

  it.each([['a normal read', false], ['a read from the start', true]])(
    'writes the offsets alone when only the time of the file changed, in %s', async (_name, fromStart) => {
      const path = write(MAIN, conversation('paginated'));
      const { sessionId } = await ingest([path]);
      const before = storedFiles(p, sessionId);
      const moved = new Date('2026-12-30T00:00:00.000Z');
      utimesSync(path, moved, moved);

      await (fromStart ? whole(path) : ingest([path]));

      expect(writtenSince(p, sessionId, before)).toEqual(['source', 'state']);
      expect(offsets().files['main']?.mtime_ms).toBe(moved.getTime());
    },
  );
});

describe('arguments that are an object and nest very deep', () => {
  it('drops the call and its result, and stores each other text', async () => {
    const path = write(MAIN, withDeep(text([
      meta(), prompt('paginated', ['Invented prompt before.']),
      response({
        type: 'function_call', id: 'fc_c1', name: 'exec_command', call_id: 'c1', arguments: { cmd: 'ls', extra: DEEP },
        internal_chat_message_metadata_passthrough: { turn_id: NEW_TURN },
      }),
      output('c1', 'Invented result.'), prompt('paginated', ['Invented prompt after.']),
    ])));

    await ingest([path]);

    expect(texts()).toEqual([
      'Invented prompt before.', '{"paths":[],"commands":["ls"]}', LISTED_FILE_DROP, 'Invented prompt after.',
    ]);
    expect([stored(DEEP_TEXT), stored('Invented result.')]).toEqual([false, false]);
  });
});
