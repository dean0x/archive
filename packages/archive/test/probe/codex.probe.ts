import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertScratchPath, createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Exit, Scratch } from '../../../../tests/helpers/agent-scratch.js';
import type { ProjectRef } from '@internal/contract';
import { connectAppServer } from '../../../../tests/helpers/codex-app-server.js';
import type { AppServer, Message } from '../../../../tests/helpers/codex-app-server.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelCall, Reply } from '../../../../tests/helpers/fake-model.js';
import { linearRunner } from '../../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { someFileHolds } from '../../../../tests/helpers/probe-controls.js';
import { inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import { storedEvents } from '../../../../tests/helpers/session-capture.js';
import { codexSource } from '../../src/agents/codex.js';
import { ingestSession } from '../../src/agents/ingest.js';
import { storePath } from '../../src/guards.js';
import { checkActiveProject } from '../../src/project.js';
import { readSideFile } from '../../src/store/agent-file.js';
import { findHeader } from '../../src/store/headers.js';
import { pathsForHeader } from '../../src/store/paths.js';
import { repairAtStart } from '../../src/store/repair.js';
import { readState } from '../../src/store/state.js';

// An opt-in probe of the real Codex program. It runs only with ARCHIVE_PROOF=1. It installs one exact version into a
// scratch folder, runs `codex exec` once and then `codex app-server` against a model server on this machine, and reads
// the session files, also with the reader of the product. Each test states a fact that such a run showed. All text is
// invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const VERSION = '0.180.0';
const PROMPT = 'Invented prompt one.';
const ENV_VALUE = 'invented-value-123';
const ARGUMENTS = '{"cmd": "cat .env"}';

/** The tests of this file that prove a check of Codex. Its server probe proves the other checks. */
const EXEC = 'gives the reader a headless prompt with the mark "no", no unknown row and no value of .env';
const LEGACY = 'reads a legacy file with each invented text one time, and adds no event after the migration';
const PAGINATED = 'reads a paginated thread and its revert file with each invented text one time, and marks the turn taken back';
// The controls of the form check: Codex itself wrote the value of .env, by its shell, so a store with no value says
// something.
const EXEC_WROTE = 'holds a tool result in two rows: the output text for the model and a command item with the same id';
const APP_WROTE = 'holds a tool call and its result as response rows of one form in both modes';
const EXEC_SUITE = `codex exec ${VERSION}`;
const APP_SUITE = `codex app-server ${VERSION}`;
const CLAIMS: readonly AgentClaim[] = [{
  agent: 'codex', version: VERSION, signedIn: false,
  checks: {
    form: [
      ...inSuite(EXEC_SUITE, EXEC_WROTE, EXEC),
      ...inSuite(`${APP_SUITE}, a command that goes on`, 'gives the reader the later output of the clean command, and no unknown row'),
      ...inSuite(APP_SUITE, APP_WROTE, LEGACY, PAGINATED),
    ],
    typed: [
      ...inSuite(EXEC_SUITE, EXEC),
      ...inSuite(APP_SUITE, LEGACY, PAGINATED, 'stores the prompt of a subagent as not from a person, in a session of its own'),
    ],
    change: inSuite(APP_SUITE, LEGACY, PAGINATED),
  },
}];
startProof(CLAIMS);
afterAll(({}, file) => recordProof(CLAIMS, file));

type Row = {
  readonly type: string;
  readonly ordinal?: number;
  readonly timestamp: string;
  readonly payload: Readonly<Record<string, any>>;
};

describe.runIf(ACTIVE)('the proof harness', () => {
  it('stops on a path that is the real home folder, lies in it or links into it', () => {
    const home = userInfo().homedir;
    const folder = mkdtempSync(join(tmpdir(), 'archive-proof-guard-'));
    try {
      symlinkSync(home, join(folder, 'link'));
      expect(() => assertScratchPath(home)).toThrow(/real home/u);
      expect(() => assertScratchPath(join(home, 'not-there', 'file'))).toThrow(/real home/u);
      expect(() => assertScratchPath(join(folder, 'link', 'x'))).toThrow(/real home/u);
      expect(() => assertScratchPath(folder)).not.toThrow();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('stops a service that a program left outside the group of its parent', async () => {
    const scratch = createScratch('harness');
    const program = join(scratch.folder('tmp', 'service'), 'sleep');
    symlinkSync('/bin/sleep', program);
    const service = spawn(program, ['30'], { detached: true, stdio: 'ignore' });
    service.unref();
    try {
      await new Promise(done => setTimeout(done, 300));
      expect(scratch.leftPrograms()).toHaveLength(1);
      scratch.close();
      await new Promise(done => setTimeout(done, 300));
      expect(scratch.leftPrograms()).toEqual([]);
    } finally {
      service.kill('SIGKILL');
    }
  });

  it('gives a child no variable that names the real home folder', () => {
    const scratch = createScratch('harness');
    try {
      expect(() => scratch.env({ CODEX_HOME: join(userInfo().homedir, 'agent') })).toThrow(/real home/u);
      expect(Object.keys(scratch.env({ CODEX_HOME: scratch.home })).filter(name => !/proxy/iu.test(name)).sort())
        .toEqual(['CODEX_HOME', 'HOME', 'LANG', 'PATH', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']);
    } finally {
      scratch.close();
    }
  });
});

describe.runIf(ACTIVE)(`codex exec ${VERSION}`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  let exit: Exit;
  let file = '';
  let rows: Row[] = [];

  const of = (type: string, payloadType: string): Row['payload'][] =>
    rows.filter(row => row.type === type && row.payload.type === payloadType).map(row => row.payload);
  const items = (type: string): Readonly<Record<string, any>>[] =>
    of('event_msg', 'item_completed').map(payload => payload.item).filter(item => item.type === type);
  const messages = (role: string): Row['payload'][] => of('response_item', 'message').filter(payload => payload.role === role);
  const provenance = (payload: Row['payload']): string[] =>
    (payload.internal_chat_message_metadata_passthrough?.content_item_metadata ?? []).map((part: any) => part.provenance.type);

  beforeAll(async () => {
    scratch = createScratch('codex');
    model = await startFakeModel();
    const installed = await scratch.install('codex', '@openai/codex', VERSION);
    const binary = join(installed, '..', 'codex-darwin-arm64', 'vendor', 'aarch64-apple-darwin', 'bin', 'codex');
    const codexHome = scratch.folder('home', '.codex');
    writeFileSync(join(codexHome, 'config.toml'), [
      'model = "gpt-5.5"', 'model_provider = "fake"', 'check_for_update_on_startup = false',
      '[model_providers.fake]', 'name = "fake"', `base_url = "${model.url}"`, 'wire_api = "responses"',
      'request_max_retries = 0', 'stream_max_retries = 0', '[analytics]', 'enabled = false', '',
    ].join('\n'));
    writeFileSync(join(scratch.work, '.env'), `SHOP_TOKEN=${ENV_VALUE}\n`);
    writeFileSync(join(scratch.work, 'AGENTS.md'), 'Invented house rule: use tabs.\n');
    model.next(
      { reasoning: 'Invented thought.', calls: [{ id: 'call_env', name: 'exec_command', args: ARGUMENTS }] },
      { text: 'Invented answer one.' },
    );
    exit = await scratch.run(binary, ['exec', '--skip-git-repo-check', PROMPT],
      { env: scratch.env({ CODEX_HOME: codexHome }), cwd: scratch.work, timeoutMs: 60_000 });
    const sessions = join(codexHome, 'sessions');
    const found = readdirSync(sessions, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.jsonl'));
    if (found.length !== 1) throw new Error(`expected one session file, found ${found.length}: ${exit.stderr.slice(-800)}`);
    file = join(sessions, found[0] ?? '');
    rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Row);
  }, 600_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    await new Promise(done => setTimeout(done, 300));
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  it('ends normally after both replies of the model server', () => {
    expect([exit.status, exit.signal, model.waiting()]).toEqual([0, null, 0]);
  });

  it('writes one file for the thread, with a date folder and the thread id in the name', () => {
    const threadId = String(rows[0]?.payload.id);
    expect(basename(file)).toMatch(new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${threadId}\\.jsonl$`, 'u'));
    expect(relative(scratch.home, file)).toMatch(/^\.codex\/sessions\/\d{4}\/\d{2}\/\d{2}\//u);
  });

  it('marks an exec session in its first row and numbers each row', () => {
    expect(rows[0]?.type).toBe('session_meta');
    expect(rows[0]?.payload).toMatchObject({
      source: 'exec', thread_source: 'user', originator: 'codex_exec', history_mode: 'paginated',
      cli_version: VERSION, cwd: scratch.work,
    });
    expect(rows.map(row => row.ordinal)).toEqual(rows.map((_, index) => index));
  });

  it('holds a typed prompt as a UserMessage item and as a response message with the provenance "user"', () => {
    expect(items('UserMessage').map(item => item.content)).toEqual([[{ type: 'text', text: PROMPT, text_elements: [] }]]);
    const typed = messages('user').filter(payload => provenance(payload).includes('user'));
    expect(typed.map(payload => payload.content)).toEqual([[{ type: 'input_text', text: PROMPT }]]);
    expect(of('event_msg', 'user_message')).toEqual([]);
  });

  it('holds injected text as a user message with no UserMessage item', () => {
    const injected = messages('user').filter(payload => !provenance(payload).includes('user'));
    expect(injected.map(provenance)).toEqual([['agents_md', 'harness']]);
    expect(JSON.stringify(items('UserMessage'))).not.toContain('Invented house rule');
  });

  it('holds an answer as an AgentMessage item and as a response message', () => {
    expect(items('AgentMessage').map(item => item.content)).toEqual([[{ type: 'Text', text: 'Invented answer one.' }]]);
    expect(messages('assistant').map(payload => payload.content)).toEqual([[{ type: 'output_text', text: 'Invented answer one.' }]]);
    expect(of('event_msg', 'agent_message')).toEqual([]);
  });

  it('keeps the arguments of a tool call as the string that the model sent', () => {
    expect(of('response_item', 'function_call').map(call => [call.name, call.call_id, call.arguments]))
      .toEqual([['exec_command', 'call_env', ARGUMENTS]]);
  });

  it(EXEC_WROTE, () => {
    const [output] = of('response_item', 'function_call_output');
    expect(output?.call_id).toBe('call_env');
    expect(output?.output).toMatch(new RegExp(`^Chunk ID: [\\s\\S]*Output:\\nSHOP_TOKEN=${ENV_VALUE}\\n$`, 'u'));
    expect(items('CommandExecution').map(item => [item.id, item.aggregated_output])).toEqual([['call_env', `SHOP_TOKEN=${ENV_VALUE}\n`]]);
  });

  it('keeps reasoning as an item and as a response row', () => {
    expect(items('Reasoning').map(item => item.summary_text)).toEqual([['Invented thought.']]);
    expect(of('response_item', 'reasoning')).toHaveLength(1);
  });

  it(EXEC, async () => {
    const project = newStore();
    try {
      const read = await readInto(project, [file]);
      expect(marksOf(read)).toEqual(['no']);
      expect(read.side.unknown).toEqual([]);
      expect(textsOf(read, 'system')).toContain(PROMPT);
      // No file of the store holds the value. The prompt shows that the search finds what the store holds.
      expect([someFileHolds(project.root, PROMPT), someFileHolds(project.root, ENV_VALUE)]).toEqual([true, false]);
    } finally {
      rmSync(project.root, { recursive: true });
    }
  });
});

/** A new project store of this repository, for what the reader takes from the files of a run. */
function newStore(): ProjectRef {
  const project = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(project));
  return project;
}

/** Read the files of one thread with the reader of the product, and store what it gives. */
async function readInto(project: ProjectRef, files: readonly string[]) {
  const key = Buffer.from(unwrap(readState(project)).hmac_key, 'hex');
  const source = unwrap(codexSource({ files, key }));
  const result = unwrap(await ingestSession(project, source, { runner: linearRunner }));
  const paths = unwrap(pathsForHeader(unwrap(findHeader(project, result.sessionId))));
  const side = unwrap(readSideFile(project, paths));
  if (side.state !== 'known') throw new Error(`side file is ${side.state}`);
  return { result, side: side.side, paths, events: storedEvents(project, result.sessionId) };
}

type Read = Awaited<ReturnType<typeof readInto>>;

const textsOf = (read: Read, kind: string): string[] => read.events.filter(event => event.kind === kind).map(event => event.text);
const marksOf = (read: Read): string[] => read.side.prompts.map(([, , mark]) => mark);
/** The texts of the events that are marked as undone. */
const undoneOf = (read: Read): string[] => read.events
  .filter(event => read.side.undone.some(([from, to]) => event.seq >= from && event.seq <= to))
  .map(event => event.text);

// A command that still runs when its first result comes. A later call of `write_stdin` brings back its output.
const SLOW_COMMAND = 'sleep 3; echo Invented late line.';
const SLOW_ARGUMENTS = JSON.stringify({ cmd: SLOW_COMMAND, yield_time_ms: 250 });
const RUNNING = /Process running with session ID (\d+)/u;

describe.runIf(ACTIVE)(`codex app-server ${VERSION}, a command that goes on`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  let rows: Row[] = [];
  let file = '';
  let sessionId = '';
  let writeStdin: Readonly<Record<string, any>> | undefined;
  const asked: unknown[] = [];
  const declined: Message[] = [];

  beforeAll(async () => {
    scratch = createScratch('codex-late');
    model = await startFakeModel();
    const installed = await scratch.install('codex', '@openai/codex', VERSION);
    const binary = join(installed, '..', 'codex-darwin-arm64', 'vendor', 'aarch64-apple-darwin', 'bin', 'codex');
    const codexHome = scratch.folder('home', '.codex');
    writeFileSync(join(codexHome, 'config.toml'), [
      'model = "gpt-5.5"', 'model_provider = "fake"', 'check_for_update_on_startup = false',
      '[model_providers.fake]', 'name = "fake"', `base_url = "${model.url}"`, 'wire_api = "responses"',
      'request_max_retries = 0', 'stream_max_retries = 0', '[analytics]', 'enabled = false', '',
    ].join('\n'));
    const env = scratch.env({ CODEX_HOME: codexHome });
    const server = await connectAppServer(
      scratch.start(binary, ['app-server'], { env, cwd: scratch.work, timeoutMs: 120_000 }),
      question => {
        if (question.method !== 'item/commandExecution/requestApproval') {
          declined.push(question);
          return undefined;
        }
        asked.push(question.params?.command);
        if (question.params?.command === `/bin/zsh -lc '${SLOW_COMMAND}'`) return { decision: 'accept' };
        declined.push(question);
        return { decision: 'decline' };
      },
    );
    const thread = await server.call('thread/start', { cwd: scratch.work, approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    // The arguments of the second call are known only when the first result names the session.
    const poll = { id: 'call_poll', name: 'write_stdin', args: '' };
    model.next(
      { calls: [{ id: 'call_slow', name: 'exec_command', args: SLOW_ARGUMENTS }] },
      {
        calls: [poll],
        when: body => {
          sessionId = RUNNING.exec(inputOf(body))?.[1] ?? '';
          poll.args = JSON.stringify({ session_id: Number(sessionId), chars: '', yield_time_ms: 10_000 });
          return sessionId !== '';
        },
      },
      { text: 'Invented answer after the command.' },
    );
    const started = await server.call('turn/start', { threadId: thread.thread.id, input: [{ type: 'text', text: PROMPT }] });
    await server.notice('turn/completed', params => params.turn.id === started.turn.id);
    await server.close();
    file = thread.thread.path;
    rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Row);
    const listed = (model.requests.find(request => Array.isArray(request.body.tools))?.body.tools ?? []) as any[];
    writeStdin = listed.find(tool => tool.name === 'write_stdin');
  }, 600_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    await pause(300);
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  const responses = (id: string): Row['payload'][] =>
    rows.filter(row => row.type === 'response_item' && row.payload.call_id === id).map(row => row.payload);

  it('asks only for the invented command, and the script accepts it', () => {
    expect(asked).toEqual([`/bin/zsh -lc '${SLOW_COMMAND}'`]);
    expect(declined).toEqual([]);
    expect(model.waiting()).toBe(0);
  });

  it('offers write_stdin with a session id that is a number', () => {
    expect(writeStdin?.parameters.properties.session_id.type).toBe('number');
    expect(Object.keys(writeStdin?.parameters.properties).sort())
      .toEqual(['chars', 'max_output_tokens', 'session_id', 'yield_time_ms']);
  });

  it('names the session of a command that still runs in the header of its first result', () => {
    const [call, result] = responses('call_slow');
    expect(call).toMatchObject({ type: 'function_call', name: 'exec_command', arguments: SLOW_ARGUMENTS });
    expect(sessionId).toMatch(/^\d+$/u);
    expect(result?.output).toMatch(new RegExp(
      `^Chunk ID: \\w+\\nWall time: [\\d.]+ seconds\\nProcess running with session ID ${sessionId}\\nOriginal token count: 0\\nOutput:\\n$`, 'u',
    ));
  });

  it('brings the later output as the result of write_stdin, with the same header and an exit code', () => {
    const [call, result] = responses('call_poll');
    expect(call).toMatchObject({ type: 'function_call', name: 'write_stdin' });
    expect(JSON.parse(call?.arguments)).toEqual({ session_id: Number(sessionId), chars: '', yield_time_ms: 10_000 });
    expect(result?.type).toBe('function_call_output');
    expect(result?.output).toMatch(
      /^Chunk ID: \w+\nWall time: [\d.]+ seconds\nProcess exited with code 0\nOriginal token count: \d+\nOutput:\nInvented late line\.\n$/u,
    );
  });

  it('gives the reader the later output of the clean command, and no unknown row', async () => {
    const project = newStore();
    try {
      const read = await readInto(project, [file]);
      expect(read.side.unknown).toEqual([]);
      expect(read.events.map(event => [event.kind, event.tool])).toEqual([
        ['system', null], ['tool_use', 'exec_command'], ['tool_result', 'exec_command'], ['tool_use', 'write_stdin'],
        ['tool_result', 'write_stdin'], ['assistant', null],
      ]);
      expect(textsOf(read, 'tool_result')[1]).toContain('Invented late line.');
    } finally {
      rmSync(project.root, { recursive: true });
    }
  });
});

// The second probe drives `codex app-server`. It runs the same invented session once in each history mode, then resumes,
// compacts and reverts it, and at the end it migrates the legacy file.

const MODES = ['legacy', 'paginated'] as const;
type Mode = (typeof MODES)[number];

const PART_ONE = 'Invented first part.';
const PART_TWO = 'Invented second part.';
const PICTURE_PROMPT = 'Look at the invented picture.';
/** A picture of one point. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SUB_PROMPT = 'Invented task for a helper.';
const BIG = Array.from({ length: 2500 }, (_, at) => `invented line ${String(at).padStart(5, '0')} of the big file\n`).join('');
const NOTE = 'Invented note line.';
const patchOf = (mode: Mode): string => `*** Begin Patch\n*** Add File: notes-${mode}.txt\n+${NOTE}\n*** End Patch\n`;

/** The only commands and patched files that the script accepts, if the server asks. */
const ACCEPTED_COMMANDS: readonly string[] = [`/bin/zsh -lc 'cat .env'`, `/bin/zsh -lc 'cat big.txt'`];
const ACCEPTED_FILES: readonly string[] = MODES.map(mode => `notes-${mode}.txt`);

/** What an action did to a session file: whether the earlier bytes stayed, and the rows that came after them. */
interface Change {
  readonly kept: boolean;
  readonly added: readonly Row[];
}

interface Session {
  readonly threadId: string;
  readonly file: string;
  readonly turns: Map<string, string>;
  readonly changes: Map<string, Change>;
  revertError: string;
}

const parse = (text: string): Row[] => text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Row);
const rowsOf = (file: string): Row[] => parse(readFileSync(file, 'utf8'));

/** The row type, the native id and the input of an event, as the key recipe of the plan takes them. */
type KeyInput = readonly [type: 'prompt' | 'answer' | 'tool_call' | 'tool_result', nativeId: string, input: string];

/** The text parts of one item are one text, joined with nothing. */
const joined = (content: readonly { readonly type: string; readonly text?: string }[]): string =>
  content.filter(part => part.type.toLowerCase() === 'text').map(part => part.text).join('');

/** The prompt, answer and tool events of a file, in both row forms. A message has an empty native id. */
const keyInputs = (rows: readonly Row[]): KeyInput[] => rows.flatMap(({ type, payload }): KeyInput[] => {
  if (payload.type === 'user_message') return [['prompt', '', payload.message]];
  if (payload.type === 'agent_message') return [['answer', '', payload.message]];
  if (payload.item?.type === 'UserMessage') return [['prompt', '', joined(payload.item.content)]];
  if (payload.item?.type === 'AgentMessage') return [['answer', '', joined(payload.item.content)]];
  if (type !== 'response_item') return [];
  if (payload.type === 'function_call') return [['tool_call', payload.call_id, payload.arguments]];
  if (payload.type === 'custom_tool_call') return [['tool_call', payload.call_id, payload.input]];
  if (String(payload.type).endsWith('_call_output')) return [['tool_result', payload.call_id, payload.output]];
  return [];
});

const inputOf = (body: Readonly<Record<string, unknown>>): string => JSON.stringify(body.input);
const pause = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms));

describe.runIf(ACTIVE)(`codex app-server ${VERSION}`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  let codexHome = '';
  const sessions = new Map<Mode, Session>();
  const asked: Message[] = [];
  const declined: Message[] = [];
  const turnStatuses: string[] = [];
  let migration: Exit;
  let legacyBefore: Row[] = [];
  /** The bytes of the legacy file before the migration rewrites it. */
  let legacyBytes = '';
  let paginated: Row[] = [];
  let migrated: Row[] = [];
  /** The session files before the migration, after it, and after the last server. */
  let filesBefore: string[] = [];
  let filesAfter: string[] = [];
  let filesAged: string[] = [];

  const rolloutFiles = (): string[] => readdirSync(codexHome, { recursive: true, encoding: 'utf8' })
    .filter(name => name.includes('rollout-')).sort();

  const answer = (question: Message, notices: readonly Message[]): Readonly<Record<string, unknown>> | undefined => {
    asked.push(question);
    if (question.method === 'item/commandExecution/requestApproval') {
      if (ACCEPTED_COMMANDS.includes(String(question.params?.command))) return { decision: 'accept' };
    } else if (question.method === 'item/fileChange/requestApproval') {
      const item = notices.find(notice => notice.method === 'item/started' && notice.params?.item.id === question.params?.itemId);
      const changes: readonly any[] = item?.params?.item.changes ?? [];
      const known = changes.every(change => ACCEPTED_FILES.some(name => change.path === join(scratch.work, name))
        && change.diff === `${NOTE}\n`);
      if (changes.length === 1 && known) return { decision: 'accept' };
    } else {
      declined.push(question);
      return undefined;
    }
    declined.push(question);
    return { decision: 'decline' };
  };

  beforeAll(async () => {
    scratch = createScratch('codex-app');
    model = await startFakeModel('Invented summary one.');
    const installed = await scratch.install('codex', '@openai/codex', VERSION);
    const binary = join(installed, '..', 'codex-darwin-arm64', 'vendor', 'aarch64-apple-darwin', 'bin', 'codex');
    codexHome = scratch.folder('home', '.codex');
    writeFileSync(join(codexHome, 'config.toml'), [
      'model = "gpt-5.5"', 'model_provider = "fake"', 'check_for_update_on_startup = false',
      '[model_providers.fake]', 'name = "fake"', `base_url = "${model.url}"`, 'wire_api = "responses"',
      'request_max_retries = 0', 'stream_max_retries = 0', '[analytics]', 'enabled = false', '',
    ].join('\n'));
    writeFileSync(join(scratch.work, '.env'), `SHOP_TOKEN=${ENV_VALUE}\n`);
    writeFileSync(join(scratch.work, 'AGENTS.md'), 'Invented house rule: use tabs.\n');
    writeFileSync(join(scratch.work, 'big.txt'), BIG);
    writeFileSync(join(scratch.work, 'picture.png'), Buffer.from(PNG, 'base64'));
    const env = scratch.env({ CODEX_HOME: codexHome });
    const open = (): Promise<AppServer> =>
      connectAppServer(scratch.start(binary, ['app-server'], { env, cwd: scratch.work, timeoutMs: 300_000 }), answer);

    const turn = async (server: AppServer, session: Session, name: string, input: readonly unknown[], replies: readonly Reply[]) => {
      model.next(...replies);
      const started = await server.call('turn/start', { threadId: session.threadId, input });
      const done = await server.notice('turn/completed', params => params.turn.id === started.turn.id);
      session.turns.set(name, started.turn.id);
      turnStatuses.push(done.params?.turn.status);
    };
    const say = (text: string) => ({ type: 'text', text });
    const call = (id: string, name: string, args: string, more: Partial<ModelCall> = {}): Reply =>
      ({ calls: [{ id, name, args, ...more }] });

    /** Runs an action and records what it did to the session file. */
    const watch = async (session: Session, name: string, action: () => Promise<unknown>): Promise<void> => {
      const before = readFileSync(session.file);
      await action();
      await pause(500);
      const after = readFileSync(session.file);
      const kept = after.subarray(0, before.length).equals(before);
      session.changes.set(name, { kept, added: parse(after.subarray(kept ? before.length : 0).toString('utf8')) });
    };

    const first = await open();
    for (const mode of MODES) {
      const thread = await first.call('thread/start', {
        historyMode: mode, cwd: scratch.work, approvalPolicy: 'untrusted', sandbox: 'workspace-write',
      });
      const session: Session = {
        threadId: thread.thread.id, file: thread.thread.path, turns: new Map(), changes: new Map(), revertError: '',
      };
      sessions.set(mode, session);
      await turn(first, session, 'typed', [say(PROMPT)],
        [{ reasoning: 'Invented thought.', calls: [{ id: 'call_env', name: 'exec_command', args: ARGUMENTS }] }, { text: 'Invented answer one.' }]);
      await turn(first, session, 'parts', [say(PART_ONE), say(PART_TWO)], [{ text: 'Invented answer two.' }]);
      await turn(first, session, 'picture', [
        say(PICTURE_PROMPT), { type: 'image', url: `data:image/png;base64,${PNG}` },
        { type: 'localImage', path: join(scratch.work, 'picture.png') },
      ], [{ text: 'Invented answer three.' }]);
      await turn(first, session, 'patch', [say('Invented patch prompt.')],
        [call('call_patch', 'apply_patch', patchOf(mode), { kind: 'custom' }), { text: 'Invented answer four.' }]);
      await turn(first, session, 'big', [say('Invented big prompt.')], [
        call('call_big', 'exec_command', '{"cmd": "cat big.txt"}'),
        call('call_whole', 'exec_command', '{"cmd": "cat big.txt", "max_output_tokens": 200000}'),
        { text: 'Invented answer five.' },
      ]);
      await turn(first, session, 'helper', [say('Invented helper prompt.')], [
        call('call_spawn', 'spawn_agent', JSON.stringify({ message: SUB_PROMPT }), { namespace: 'multi_agent_v1' }),
        { text: 'Invented helper answer.', when: body => inputOf(body).includes(SUB_PROMPT) && !inputOf(body).includes('call_spawn') },
        { text: 'Invented answer six.', when: body => inputOf(body).includes('call_spawn') },
      ]);
      // The helper runs on its own, so wait until it took its reply, each file has the end of a turn, and the file of
      // the parent has the report of the helper. That report comes after the last turn of the helper.
      for (let at = 0; at < 100; at += 1) {
        const ended = rolloutFiles().every(name => readFileSync(join(codexHome, name), 'utf8').includes('"task_complete"'));
        const reported = readFileSync(session.file, 'utf8').includes('subagent_notification');
        if (model.waiting() === 0 && ended && reported) break;
        await pause(200);
      }
    }
    await first.close();

    const second = await open();
    for (const mode of MODES) {
      const session = sessions.get(mode)!;
      await watch(session, 'resume', async () => {
        await second.call('thread/resume', { threadId: session.threadId });
        await turn(second, session, 'resumed', [say('Invented prompt after resume.')], [{ text: 'Invented answer seven.' }]);
      });
      await watch(session, 'compact', async () => {
        await second.call('thread/compact/start', { threadId: session.threadId });
        const earlier = new Set(session.turns.values());
        const done = await second.notice('turn/completed', params =>
          params.threadId === session.threadId && !earlier.has(params.turn.id));
        turnStatuses.push(done.params?.turn.status);
        session.turns.set('compact', done.params?.turn.id);
      });
      await watch(session, 'after compact', () =>
        turn(second, session, 'compacted', [say('Invented prompt after compact.')], [{ text: 'Invented answer eight.' }]));
      await turn(second, session, 'undone', [say('Invented prompt to take back.')], [{ text: 'Invented answer to take back.' }]);
      await watch(session, 'revert', async () => {
        try {
          await second.call('thread/revert', { threadId: session.threadId, beforeTurnId: session.turns.get('undone') });
        } catch (error) {
          session.revertError = String(error);
        }
      });
      await watch(session, 'after revert', () =>
        turn(second, session, 'reverted', [say('Invented prompt after revert.')], [{ text: 'Invented answer nine.' }]));
    }
    await second.close();

    const legacy = sessions.get('legacy')!;
    legacyBefore = rowsOf(legacy.file);
    legacyBytes = readFileSync(legacy.file, 'utf8');
    paginated =rowsOf(sessions.get('paginated')!.file);
    filesBefore = rolloutFiles();
    await watch(legacy, 'migrate', async () => {
      migration = await scratch.run(binary, ['migrate-rollouts', '--apply', '--json'], { env, cwd: scratch.work, timeoutMs: 60_000 });
    });
    migrated = rowsOf(legacy.file);
    filesAfter = rolloutFiles();

    // No request asks for the compression of a file, so make each file old and let a server run for a while.
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    for (const name of rolloutFiles()) utimesSync(join(codexHome, name), old, old);
    const third = await open();
    await third.call('thread/list', {});
    await pause(8000);
    await third.close();
    filesAged = rolloutFiles();
  }, 600_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    await pause(300);
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  const meta = (rows: readonly Row[]): Row['payload'] => rows[0]!.payload;
  const payloads = (rows: readonly Row[], type: string): Row['payload'][] =>
    rows.filter(row => row.payload.type === type).map(row => row.payload);
  const items = (rows: readonly Row[], type: string): Readonly<Record<string, any>>[] =>
    payloads(rows, 'item_completed').map(payload => payload.item).filter(item => item.type === type);
  const userMessages = (rows: readonly Row[]): Row['payload'][] =>
    rows.filter(row => row.type === 'response_item' && row.payload.role === 'user').map(row => row.payload);
  const provenance = (payload: Row['payload']): string[] =>
    (payload.internal_chat_message_metadata_passthrough?.content_item_metadata ?? []).map((part: any) => part.provenance.type);
  const injected = (rows: readonly Row[]): string[] =>
    userMessages(rows).filter(payload => !provenance(payload).includes('user')).map(payload => provenance(payload).join('+'));
  /** The response message of the prompt whose first text is this one. */
  const sent = (rows: readonly Row[], text: string): Row['payload'] =>
    userMessages(rows).find(payload => payload.content[0].text === text)!;
  const promptRow = (rows: readonly Row[], text: string): Row['payload'] =>
    payloads(rows, 'user_message').find(payload => payload.message.startsWith(text))!;
  const promptItem = (rows: readonly Row[], text: string): Readonly<Record<string, any>> =>
    items(rows, 'UserMessage').find(item => item.content[0].text.startsWith(text))!;
  const callRows = (rows: readonly Row[], id: string): Row['payload'][] =>
    rows.filter(row => row.type === 'response_item' && row.payload.call_id === id).map(row => row.payload);
  const sessionFiles = (): Row[][] => filesAfter.filter(name => name.endsWith('.jsonl')).map(name => rowsOf(join(codexHome, name)));
  const children = (): Row[][] => sessionFiles().filter(rows => meta(rows).thread_source === 'subagent');
  const reverted = (): Row[] => sessionFiles().find(rows => meta(rows).history_base !== undefined && meta(rows).history_base !== null)!;
  const change = (mode: Mode, name: string): Change => sessions.get(mode)!.changes.get(name)!;

  it('ends each turn normally and takes each reply of the model server', () => {
    expect([...new Set(turnStatuses)]).toEqual(['completed']);
    expect(model.waiting()).toBe(0);
  });

  it('asks only for the invented commands and patches, and the script accepts each one', () => {
    const inOneMode = [
      ['item/commandExecution/requestApproval', ACCEPTED_COMMANDS[0]], ['item/fileChange/requestApproval', 'call_patch'],
      ['item/commandExecution/requestApproval', ACCEPTED_COMMANDS[1]], ['item/commandExecution/requestApproval', ACCEPTED_COMMANDS[1]],
    ];
    expect(asked.map(question => [question.method, question.params?.command ?? question.params?.itemId]))
      .toEqual([...inOneMode, ...inOneMode]);
    expect(declined).toEqual([]);
  });

  it('marks a session as "vscode", with the client name as originator and no thread source', () => {
    for (const [mode, rows] of [['legacy', legacyBefore], ['paginated', paginated]] as const) {
      expect(meta(rows)).toMatchObject({ source: 'vscode', originator: 'archive_probe', history_mode: mode });
      expect(meta(rows)).not.toHaveProperty('thread_source');
    }
  });

  it('numbers the rows of a paginated file and not the rows of a legacy file', () => {
    expect(legacyBefore.filter(row => row.ordinal !== undefined)).toEqual([]);
    expect(paginated.map(row => row.ordinal)).toEqual(paginated.map((_, index) => index));
  });

  it('holds a prompt and an answer in a legacy file as event rows with no item and no id', () => {
    expect(promptRow(legacyBefore, PROMPT)).toEqual({
      type: 'user_message', message: PROMPT, images: [], local_images: [], audio: [], local_audio: [], text_elements: [],
    });
    expect(payloads(legacyBefore, 'agent_message')[0]).toMatchObject({ message: 'Invented answer one.' });
    expect(payloads(legacyBefore, 'item_completed')).toEqual([]);
    expect(sent(legacyBefore, PROMPT).content).toEqual([{ type: 'input_text', text: PROMPT }]);
    expect(provenance(sent(legacyBefore, PROMPT))).toEqual(['user']);
  });

  it('holds a prompt and an answer in a paginated file as items with ids', () => {
    expect(promptItem(paginated, PROMPT)).toMatchObject({ content: [{ type: 'text', text: PROMPT, text_elements: [] }] });
    expect(promptItem(paginated, PROMPT).id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(items(paginated, 'AgentMessage')[0]?.content).toEqual([{ type: 'Text', text: 'Invented answer one.' }]);
    expect([...payloads(paginated, 'user_message'), ...payloads(paginated, 'agent_message')]).toEqual([]);
    expect(provenance(sent(paginated, PROMPT))).toEqual(['user']);
  });

  it(APP_WROTE, () => {
    for (const rows of [legacyBefore, paginated]) {
      const [call, result] = callRows(rows, 'call_env');
      expect(call).toMatchObject({ type: 'function_call', name: 'exec_command', arguments: ARGUMENTS });
      expect(result?.type).toBe('function_call_output');
      expect(result?.output).toMatch(new RegExp(`^Chunk ID: [\\s\\S]*Output:\\nSHOP_TOKEN=${ENV_VALUE}\\n$`, 'u'));
    }
  });

  it('adds a command item with the same result only in a paginated file', () => {
    expect(items(paginated, 'CommandExecution').map(item => item.id)).toEqual(['call_env', 'call_big', 'call_whole']);
    expect(items(paginated, 'CommandExecution')[0]?.aggregated_output).toBe(`SHOP_TOKEN=${ENV_VALUE}\n`);
    expect(legacyBefore.filter(row => row.type === 'event_msg' && String(row.payload.type).startsWith('exec_command'))).toEqual([]);
  });

  it('holds injected text as a response message with no prompt row', () => {
    for (const rows of [legacyBefore, paginated]) {
      // The project rule file comes first. The report of the helper can come before or after the context of the resume.
      expect(injected(rows)[0]).toBe('agents_md+harness');
      expect(injected(rows)).toEqual(expect.arrayContaining(['tool', 'harness']));
      const prompts = [...payloads(rows, 'user_message'), ...items(rows, 'UserMessage')];
      expect(JSON.stringify(prompts)).not.toMatch(/house rule|subagent_notification|environment_context/u);
    }
  });

  it('keeps two text parts of one prompt in one row, and a legacy row joins them with nothing', () => {
    const parts = [{ type: 'input_text', text: PART_ONE }, { type: 'input_text', text: PART_TWO }];
    expect(sent(legacyBefore, PART_ONE).content).toEqual(parts);
    expect(sent(paginated, PART_ONE).content).toEqual(parts);
    expect(promptRow(legacyBefore, PART_ONE).message).toBe(PART_ONE + PART_TWO);
    expect(promptItem(paginated, PART_ONE).content.map((part: any) => part.text)).toEqual([PART_ONE, PART_TWO]);
  });

  it('holds a picture in the prompt row as a data URL or as a file path', () => {
    const url = `data:image/png;base64,${PNG}`;
    const path = join(scratch.work, 'picture.png');
    expect(promptRow(legacyBefore, PICTURE_PROMPT)).toMatchObject({
      message: PICTURE_PROMPT, images: [url], local_images: [path], image_order: ['inline'],
    });
    expect(promptItem(paginated, PICTURE_PROMPT).content).toEqual([
      { type: 'text', text: PICTURE_PROMPT, text_elements: [] }, { type: 'image', image_url: url }, { type: 'local_image', path },
    ]);
  });

  it('puts the bytes of a picture file in the response message, between two texts of the program', () => {
    const message = sent(paginated, PICTURE_PROMPT);
    expect(message.content.map((part: any) => part.type))
      .toEqual(['input_text', 'input_image', 'input_text', 'input_image', 'input_text']);
    expect(message.content[3].image_url).toBe(`data:image/png;base64,${PNG}`);
    expect(provenance(message)).toEqual(['user', 'user', 'harness', 'user', 'harness']);
  });

  it('holds apply_patch as a custom tool call and a custom tool result with the same call id', () => {
    for (const [mode, rows] of [['legacy', legacyBefore], ['paginated', paginated]] as const) {
      const [call, result] = callRows(rows, 'call_patch').filter(payload => payload.type.startsWith('custom_'));
      expect(call).toMatchObject({ type: 'custom_tool_call', name: 'apply_patch', input: patchOf(mode) });
      expect(result?.type).toBe('custom_tool_call_output');
      expect(result?.output).toMatch(new RegExp(`^Exit code: 0\\n[\\s\\S]*A notes-${mode}\\.txt\\n$`, 'u'));
    }
  });

  it('adds one more row for a patch: patch_apply_end in legacy, a FileChange item in paginated', () => {
    expect(payloads(legacyBefore, 'patch_apply_end').map(row => [row.call_id, row.success])).toEqual([['call_patch', true]]);
    expect(items(paginated, 'FileChange').map(item => [item.id, item.status])).toEqual([['call_patch', 'completed']]);
  });

  it('cuts a result of 90,000 bytes in the response row, also if the call asks for more', () => {
    for (const rows of [legacyBefore, paginated]) {
      for (const id of ['call_big', 'call_whole']) {
        const output = String(callRows(rows, id)[1]?.output);
        expect(output).toContain('Warning: truncated output (original token count: 22500)');
        expect(output).toContain('12500 tokens truncated');
        expect(output.length).toBeLessThan(41_000);
      }
    }
  });

  it('cuts the same result to 64 KiB in the command item, and no file of the Codex home holds the middle', () => {
    const [, big] = items(paginated, 'CommandExecution');
    expect(Buffer.byteLength(big?.aggregated_output)).toBe(65_536);
    expect(big?.aggregated_output).toContain('command output truncated for persistence');
    const holders = readdirSync(codexHome, { recursive: true, encoding: 'utf8' }).filter(name =>
      statSync(join(codexHome, name)).isFile() && readFileSync(join(codexHome, name)).includes('line 01200 of the big file'));
    expect(holders).toEqual([]);
  });

  it('writes a subagent to its own file, with the parent id and the session id of the parent', () => {
    const parents = [meta(legacyBefore), meta(paginated)];
    expect(children()).toHaveLength(2);
    for (const rows of children()) {
      const parent = parents.find(candidate => candidate.id === meta(rows).parent_thread_id);
      expect(meta(rows)).toMatchObject({
        session_id: parent?.id, thread_source: 'subagent', originator: 'archive_probe',
        source: { subagent: { thread_spawn: { parent_thread_id: parent?.id, depth: 1 } } },
      });
      expect(meta(rows).id).not.toBe(parent?.id);
    }
  });

  it('writes the file of a subagent as paginated, also if its parent is legacy', () => {
    expect(children().map(rows => meta(rows).history_mode)).toEqual(['paginated', 'paginated']);
  });

  it('gives the prompt of a subagent the same row marks as a typed prompt', () => {
    for (const rows of children()) {
      expect(items(rows, 'UserMessage').map(item => item.content[0].text)).toEqual([SUB_PROMPT]);
      expect(provenance(sent(rows, SUB_PROMPT))).toEqual(['user']);
    }
  });

  it('holds the spawn call in the parent as a function call, and as a collab item only in paginated', () => {
    for (const rows of [legacyBefore, paginated]) {
      expect(callRows(rows, 'call_spawn')[0]).toMatchObject({ name: 'spawn_agent', namespace: 'multi_agent_v1' });
    }
    expect(items(paginated, 'CollabAgentToolCall').map(item => [item.id, item.prompt])).toEqual([['call_spawn', SUB_PROMPT]]);
    expect(legacyBefore.filter(row => String(row.payload.type).startsWith('collab'))).toEqual([]);
  });

  it('only appends on resume and on compact, with no second first row', () => {
    for (const mode of MODES) {
      for (const name of ['resume', 'compact', 'after compact']) {
        expect([mode, name, change(mode, name).kept]).toEqual([mode, name, true]);
        expect(change(mode, name).added.filter(row => row.type === 'session_meta')).toEqual([]);
      }
    }
  });

  it('copies earlier messages into the compacted row, with their ids, and repeats no prompt row', () => {
    for (const mode of MODES) {
      const rows = mode === 'legacy' ? legacyBefore : paginated;
      const added = change(mode, 'compact').added;
      const compacted = added.find(row => row.type === 'compacted')!.payload;
      const copy = compacted.replacement_history.find((payload: any) => payload.content?.[0]?.text === PROMPT);
      expect(copy?.id).toBe(sent(rows, PROMPT).id);
      expect(keyInputs(added).filter(([type]) => type === 'prompt')).toEqual([]);
    }
  });

  it('holds the same summary text in the compacted row of both modes', () => {
    const summaries = MODES.map(mode => change(mode, 'compact').added.find(row => row.type === 'compacted')!.payload.message);
    expect(summaries[0]).toContain('Invented summary one.');
    expect(summaries[1]).toBe(summaries[0]);
  });

  it('writes the summary of a compact as an assistant message with no answer row', () => {
    for (const mode of MODES) {
      const added = change(mode, 'compact').added;
      expect(added.filter(row => row.payload.role === 'assistant').map(row => row.payload.content[0].text))
        .toEqual(['Invented summary one.']);
      expect([...payloads(added, 'agent_message'), ...items(added, 'AgentMessage')]).toEqual([]);
    }
  });

  it('refuses to revert a legacy thread and leaves its file as it was', () => {
    expect(sessions.get('legacy')!.revertError).toContain('thread/revert only supports paginated threads');
    expect(change('legacy', 'revert')).toEqual({ kept: true, added: [] });
  });

  it('writes no row to the old file of a reverted thread, also not for the next turn', () => {
    expect(sessions.get('paginated')!.revertError).toBe('');
    expect(change('paginated', 'revert')).toEqual({ kept: true, added: [] });
    expect(change('paginated', 'after revert')).toEqual({ kept: true, added: [] });
    expect(promptItem(paginated, 'Invented prompt to take back.')).toBeDefined();
  });

  it('continues a reverted thread in a new file whose first row says where the old one stops', () => {
    const rows = reverted();
    const { id } = meta(paginated);
    const base = meta(rows).history_base;
    const old = readFileSync(sessions.get('paginated')!.file);
    const name = filesAfter.find(path => path.includes(`${id}_`));
    expect(name).toMatch(/rollout-[0-9T-]+-[0-9a-f-]{36}_[0-9a-f-]{36}\.jsonl$/u);
    expect(meta(rows).id).toBe(id);
    expect(base).toMatchObject({ thread_id: id });
    expect(rows[0]?.ordinal).toBe(base.end_ordinal_exclusive);
    // The first row that the base leaves out is the start of the turn that was taken back.
    const [first] = parse(old.subarray(base.end_byte_offset).toString('utf8'));
    expect([first?.ordinal, first?.payload.type, first?.payload.turn_id])
      .toEqual([base.end_ordinal_exclusive, 'task_started', sessions.get('paginated')!.turns.get('undone')]);
    expect(items(rows, 'UserMessage').map(item => item.content[0].text)).toEqual(['Invented prompt after revert.']);
  });

  it('keeps the earlier bytes of a file through resume, compact and revert', () => {
    for (const mode of MODES) {
      const kept = [...sessions.get(mode)!.changes].filter(([name]) => name !== 'migrate').map(([, value]) => value.kept);
      expect(kept).toEqual([true, true, true, true, true]);
    }
  });

  it('migrates a legacy file in place, and keeps no copy of the old rows', () => {
    const report = JSON.parse(migration.stdout) as { outcomes: { thread_id: string; status: string }[] };
    expect(report.outcomes.filter(outcome => outcome.status === 'migrated').map(outcome => outcome.thread_id))
      .toEqual([meta(legacyBefore).id]);
    expect(change('legacy', 'migrate').kept).toBe(false);
    expect(meta(migrated).history_mode).toBe('paginated');
    expect(filesAfter.filter(name => name.endsWith('.jsonl'))).toEqual(filesBefore);
    expect(sessionFiles().flatMap(rows => payloads(rows, 'user_message'))).toEqual([]);
  });

  it('keeps each response row and the compacted row byte for byte when it migrates', () => {
    const same = (rows: readonly Row[]): string[] => rows.filter(row => row.type === 'response_item' || row.type === 'compacted')
      .map(row => JSON.stringify([row.timestamp, row.payload]));
    expect(same(migrated)).toEqual(same(legacyBefore));
  });

  it('gives each prompt, answer and tool text the same key input before and after the migration', () => {
    const before = keyInputs(legacyBefore);
    expect(before.map(([type]) => type)).toEqual(expect.arrayContaining(['prompt', 'answer', 'tool_call', 'tool_result']));
    expect(before).toContainEqual(['prompt', '', PART_ONE + PART_TWO]);
    expect(keyInputs(migrated)).toEqual(before);
  });

  it('gives each prompt and answer the same key input in a legacy and in a paginated session', () => {
    const texts = (rows: readonly Row[]) => keyInputs(rows).filter(([type]) => type === 'prompt' || type === 'answer');
    // The paginated session has its last turn in the second file. The legacy session took no turn back.
    expect(texts(legacyBefore)).toHaveLength(20);
    expect(texts([...paginated, ...reverted()])).toEqual(texts(legacyBefore));
  });

  it('wrote no .zst file, also not for files that were 40 days old', () => {
    expect(filesAged.filter(name => name.endsWith('.zst'))).toEqual([]);
    expect(filesAged).toEqual(filesAfter);
  });

  // The reader of the product on the files of this run: the checks of form, typed and change.

  /** Each prompt of one session, as the one text that the store must hold, in the order of the turns. */
  const PROMPTS = [
    PROMPT, PART_ONE + PART_TWO, PICTURE_PROMPT, 'Invented patch prompt.', 'Invented big prompt.', 'Invented helper prompt.',
    'Invented prompt after resume.', 'Invented prompt after compact.', 'Invented prompt to take back.',
    'Invented prompt after revert.',
  ];
  const ANSWERS = [
    ...['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map(count => `Invented answer ${count}.`),
    'Invented answer to take back.', 'Invented answer nine.',
  ];
  const threadFiles = (mode: Mode): string[] => {
    const { threadId } = sessions.get(mode)!;
    return filesAfter.filter(name => name.includes(threadId)).map(name => join(codexHome, name));
  };
  const checkForm = (project: ProjectRef, read: Read): void => {
    expect(read.side.unknown).toEqual([]);
    expect(PROMPTS.map(prompt => textsOf(read, 'system').filter(text => text === prompt).length)).toEqual(PROMPTS.map(() => 1));
    // Only the typed prompts have a mark: injected text and a tool result have none.
    expect(read.side.prompts.length).toBe(PROMPTS.length);
    expect(textsOf(read, 'assistant')).toEqual(ANSWERS);
    expect(textsOf(read, 'summary')).toEqual([expect.stringContaining('Invented summary one.')]);
    expect(textsOf(read, 'tool_use')).toHaveLength(5);
    expect(textsOf(read, 'tool_result')).toHaveLength(5);
    // No file of the store holds the value. The prompt shows that the search finds what the store holds.
    expect([someFileHolds(project.root, PROMPT), someFileHolds(project.root, ENV_VALUE)]).toEqual([true, false]);
    expect(read.events.filter(event => event.text.includes(PNG))).toEqual([]);
    expect(read.side.dropped.pictures).toBe(2);
  };

  it('reads a legacy file with each invented text one time, and adds no event after the migration', async () => {
    const project = newStore();
    const folder = mkdtempSync(join(scratch.folder('tmp'), 'legacy-'));
    const before = join(folder, basename(sessions.get('legacy')!.file));
    writeFileSync(before, legacyBytes);
    try {
      const first = await readInto(project, [before]);
      checkForm(project, first);
      expect(marksOf(first)).toEqual(['first', ...PROMPTS.slice(1).map(() => 'later')]);
      expect(await readInto(project, [before])).toMatchObject({ result: { added: 0 } });

      const after = await readInto(project, threadFiles('legacy'));
      expect(after.result).toMatchObject({ added: 0, fromStart: true });
      expect(after.events).toEqual(first.events);
      expect(after.side.unknown).toEqual([]);
      expect(marksOf(after)).toEqual(marksOf(first));
    } finally {
      rmSync(project.root, { recursive: true });
    }
  });

  it('reads a paginated thread and its revert file with each invented text one time, and marks the turn taken back', async () => {
    const project = newStore();
    try {
      const files = threadFiles('paginated');
      expect(files).toHaveLength(2);
      const read = await readInto(project, files);
      checkForm(project, read);
      expect(marksOf(read)).toEqual(['first', ...PROMPTS.slice(1).map(() => 'later')]);
      // The turn that was taken back, and nothing else.
      expect(undoneOf(read)).toEqual(['Invented prompt to take back.', 'Invented answer to take back.']);
      expect(await readInto(project, files)).toMatchObject({ result: { added: 0, fromStart: false } });
      rmSync(storePath(project, read.paths.source));
      expect(await readInto(project, files)).toMatchObject({ result: { added: 0, fromStart: true } });
    } finally {
      rmSync(project.root, { recursive: true });
    }
  });

  it('stores the prompt of a subagent as not from a person, in a session of its own', async () => {
    const project = newStore();
    try {
      const ids = new Set<string>();
      const names = filesAfter.filter(file => file.endsWith('.jsonl'));
      for (const name of names.filter(file => meta(rowsOf(join(codexHome, file))).thread_source === 'subagent')) {
        const read = await readInto(project, [join(codexHome, name)]);
        ids.add(read.result.sessionId);
        expect(read.side.unknown).toEqual([]);
        expect(marksOf(read)).toEqual(['no']);
        expect(textsOf(read, 'system')).toContain(SUB_PROMPT);
      }
      expect(ids.size).toBe(2);
    } finally {
      rmSync(project.root, { recursive: true });
    }
  });
});
