import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseAgentKey } from '@internal/contract';
import type { ArchiveEvent } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAcp } from '../../../../tests/helpers/acp.js';
import type { Acp } from '../../../../tests/helpers/acp.js';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { linearRunner } from '../../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { waitFor } from '../../../../tests/helpers/built-bin.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelCall } from '../../../../tests/helpers/fake-model.js';
import { messagesWith, ofCall, silentWays, someFileHolds } from '../../../../tests/helpers/probe-controls.js';
import { inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import { storedEvents } from '../../../../tests/helpers/session-capture.js';
import type { FormRow, FormSession } from '../../src/agents/form.js';
import { ingestSession } from '../../src/agents/ingest.js';
import { AGENT_READERS, LIST_LIMITS } from '../../src/agents/readers.js';
import type { AgentReader } from '../../src/agents/readers.js';
import { toolTableOf } from '../../src/agents/tools.js';
import { checkActiveProject } from '../../src/project.js';
import { readSideFile } from '../../src/store/agent-file.js';
import { findHeader } from '../../src/store/headers.js';
import { pathsForHeader } from '../../src/store/paths.js';
import { repairAtStart } from '../../src/store/repair.js';
import { readState } from '../../src/store/state.js';

// An opt-in probe of the real Qwen Code and Gemini CLI programs. It runs only with ARCHIVE_PROOF=1. It installs one exact
// version of each into a scratch folder, runs one invented session against a model server on this machine, and reads the
// session files, also with the reader of the product. Each test states a fact that such a run showed. All text is
// invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const QWEN_VERSION = '0.35.0';
const GEMINI_VERSION = '0.74.1';
const ENV_VALUE = 'invented-value-123';

/** The tests of this file that prove a check of each agent. Their server probe proves the other checks. */
const FORM = 'gives the reader no unknown row, each invented text one time and no value of a listed file';
const QWEN_SUITE = `qwen code ${QWEN_VERSION}`;
const GEMINI_SUITE = `gemini cli ${GEMINI_VERSION}`;
const CLAIMS: readonly AgentClaim[] = [{
  agent: 'qwen-code', version: QWEN_VERSION, signedIn: false,
  checks: {
    form: inSuite(QWEN_SUITE, FORM),
    typed: inSuite(QWEN_SUITE, 'marks as typed none of the prompts, as later the ones of a person, and as no the notice of a task'),
    change: inSuite(QWEN_SUITE, FORM),
  },
}, {
  agent: 'gemini-cli', version: GEMINI_VERSION, signedIn: false,
  checks: {
    form: inSuite(GEMINI_SUITE, FORM),
    typed: inSuite(GEMINI_SUITE, 'marks the prompts of a person as later, and the words of the program and of a subagent as no'),
    change: inSuite(GEMINI_SUITE, FORM, 'marks the turn that a person took back with /rewind, and stores the next one'),
  },
}];
startProof(CLAIMS);
afterAll(({}, file) => recordProof(CLAIMS, file));
const PEM_VALUE = 'invented-pem-value-456';
const MODEL = 'invented-model';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SUMMARY = '<state_snapshot>Invented compaction summary.</state_snapshot>';
type Raw = Readonly<Record<string, any>>;

const call = (id: string, name: string, args: Raw): ModelCall => ({ id, name, args: JSON.stringify(args) });
const say = (text: string): Raw => ({ type: 'text', text });
const linesOf = (path: string): Raw[] =>
  readFileSync(path, 'utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Raw);

/** One stored session: what the reader gave for it, and what the store holds. */
interface Stored {
  readonly path: string;
  readonly session: FormSession;
  readonly rows: readonly FormRow[];
  readonly unknown: unknown;
  readonly events: readonly ArchiveEvent[];
  /** The texts of the events that are marked as undone. */
  readonly undone: readonly string[];
}

/** Stores each session of an agent in a new project, with the reader of the product. */
async function storeAll(agent: string, places: readonly string[]) {
  const reader = AGENT_READERS.find(one => one.agent === agent) as AgentReader;
  const project = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(project));
  const key = Buffer.from(unwrap(readState(project)).hmac_key, 'hex');
  const sessions: Stored[] = [];
  // As a scan does: a session comes after the sessions that it is from.
  const found = unwrap(reader.list(places, LIST_LIMITS)).sessions
    .map(listed => ({ listed, parents: unwrap(reader.head(listed, key)).parents.length }))
    .toSorted((a, b) => a.parents - b.parents);
  for (const { listed } of found) {
    const source = unwrap(reader.source(listed, key));
    const opened = unwrap(source.open(undefined));
    const rows: FormRow[] = [];
    for (let chunks = 0; chunks < 100; chunks += 1) {
      const chunk = unwrap(opened.next());
      rows.push(...chunk.rows);
      if (chunk.done) break;
    }
    const made = unwrap(await ingestSession(project, source, { runner: linearRunner }));
    const side = unwrap(readSideFile(project, unwrap(pathsForHeader(unwrap(findHeader(project, made.sessionId))))));
    if (side.state !== 'known') throw new Error(`side file is ${side.state}`);
    const events = storedEvents(project, made.sessionId);
    const undone = events.filter(event => side.side.undone.some(([from, to]) => event.seq >= from && event.seq <= to));
    sessions.push({
      path: listed.files[0]?.path ?? '', session: source.session, rows, unknown: side.side.unknown, events,
      undone: undone.map(event => event.text),
    });
  }
  return {
    sessions, holds: (needle: string) => someFileHolds(project.root, needle),
    remove: () => rmSync(project.root, { recursive: true }),
    of: (prompt: string): Stored => {
      const found = sessions.find(one => one.events.some(event => event.text === prompt));
      if (found === undefined) throw new Error(`no session with ${prompt}`);
      return found;
    },
  };
}

const count = (stored: Stored, text: string): number => stored.events.filter(event => event.text === text).length;
const marks = (stored: Stored): [string, string][] =>
  stored.rows.flatMap(row => (row.type === 'prompt' ? [[row.text.split('\n')[0]?.slice(0, 50) ?? '', row.mark]] : []));

describe.runIf(ACTIVE)(`qwen code ${QWEN_VERSION}`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  const notes: string[] = [];
  const exits: unknown[] = [];
  let home = '';
  let session = '';
  let archived = { status: 0, body: {} as Raw };

  beforeAll(async () => {
    scratch = createScratch('qwen-session');
    model = await startFakeModel(SUMMARY);
    const installed = await scratch.install('qwen', '@qwen-code/qwen-code', QWEN_VERSION);
    const program = join(installed, 'cli-entry.js');
    home = scratch.folder('home', '.qwen');
    writeFileSync(join(home, 'settings.json'), JSON.stringify({
      security: { auth: { selectedType: 'openai' } },
      privacy: { usageStatisticsEnabled: false },
      telemetry: { enabled: false },
      general: { enableAutoUpdate: false },
      // Calls of the program to the model of their own would take replies of the script.
      memory: { enableManagedAutoMemory: false, enableManagedAutoDream: false, enableAutoSkill: false },
      model: { skipNextSpeakerCheck: true },
      ui: { enableFollowupSuggestions: false },
    }));
    writeFileSync(join(scratch.work, '.env'), `SHOP_TOKEN=${ENV_VALUE}\n`);
    const env = scratch.env({ OPENAI_API_KEY: 'invented-key', OPENAI_BASE_URL: model.url, OPENAI_MODEL: MODEL });
    const options = { env, cwd: scratch.work, timeoutMs: 300_000 };

    const start = async (): Promise<Acp> => connectAcp(scratch.start(process.execPath, [program, '--acp'], options));
    const step = async <T>(what: string, run: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await run();
      } catch (error) {
        notes.push(`${what}: ${String(error).slice(0, 500)}`);
        return undefined;
      }
    };
    writeFileSync(join(scratch.work, 'shop.pem'), `${PEM_VALUE}\n`);
    const acp = await start();
    session = String((await acp.call('session/new', { cwd: scratch.work, mcpServers: [] })).sessionId);
    const prompt = (id: string, ...parts: readonly (string | Raw)[]) => step(String(parts[0]), () =>
      acp.call('session/prompt', { sessionId: id, prompt: parts.map(part => typeof part === 'string' ? say(part) : part) }));

    model.next(
      { calls: [call('call_read', 'read_file', { file_path: join(scratch.work, '.env') })] },
      { calls: [call('call_pem', 'read_file', { file_path: join(scratch.work, 'shop.pem') })] },
      { text: 'Invented answer one.' },
    );
    await prompt(session, 'Invented prompt one.');
    model.next(
      { reasoning: 'Invented thought.', calls: [call('call_cat', 'run_shell_command', { command: 'cat .env shop.pem', is_background: false })] },
      { text: 'Invented answer two.' },
    );
    await prompt(session, 'Invented first part.', 'Invented second part.', { type: 'image', data: PNG, mimeType: 'image/png' });
    model.next({ text: 'Invented attached answer.' });
    await prompt(session, 'Invented attached prompt @shop.pem');
    model.next({ text: 'Invented linked answer. '.repeat(2_000) });
    await prompt(session, 'Invented linked prompt.', { type: 'resource_link', uri: `file://${join(scratch.work, 'shop.pem')}`, name: 'shop.pem' });
    model.next(
      {
        calls: [
          call('call_write', 'write_file', { file_path: join(scratch.work, 'notes.txt'), content: 'Invented note line.\n' }),
          call('call_edit', 'edit', { file_path: join(scratch.work, '.env'), old_string: 'SHOP', new_string: 'SHOP_A' }),
          call('call_grep', 'grep_search', { pattern: 'SHOP', path: join(scratch.work, '.env') }),
          call('call_glob', 'glob', { pattern: '*.txt' }),
          call('call_ls', 'list_directory', { path: scratch.work }),
        ],
      },
      { text: 'Invented answer three.' },
    );
    await prompt(session, 'Invented prompt three.');
    model.next(
      { calls: [call('call_agent', 'agent', { description: 'Invented task', prompt: 'Invented subagent task.', subagent_type: 'general-purpose' })] },
      { text: 'Invented subagent answer.' },
      { text: 'Invented answer after the subagent.' },
    );
    await prompt(session, 'Invented subagent prompt.');
    model.next({ text: 'Invented undone answer.' });
    await prompt(session, 'Invented undone prompt.');
    // The end of the background agent starts a turn of its own, and a rewind waits for it.
    await step('rewind', async () => {
      for (let tries = 1; ; tries += 1) {
        try {
          return await acp.call('qwen/control/session/rewind', { sessionId: session, targetTurnIndex: 5 });
        } catch (error) {
          if (tries >= 20) throw error;
          await new Promise(done => setTimeout(done, 500));
        }
      }
    });
    model.next({ text: 'Invented answer after the rewind.', inputTokens: 60_000 });
    await prompt(session, 'Invented prompt after the rewind.');
    await prompt(session, '/compress');
    model.next({ text: 'Invented answer after the compaction.' });
    await prompt(session, 'Invented prompt after the compaction.');
    const branch = await step('branch', () => acp.call('qwen/control/session/branch', { sessionId: session, name: 'invented-branch' }));
    await step('first close', () => acp.close());

    const again = await start();
    await step('load', () => again.call('session/load', { sessionId: session, cwd: scratch.work, mcpServers: [] }));
    model.next({ text: 'Invented resumed answer.' });
    await step('resumed', () => again.call('session/prompt', { sessionId: session, prompt: [say('Invented resumed prompt.')] }));
    if (typeof branch?.newSessionId === 'string') {
      await step('load branch', () => again.call('session/load', { sessionId: branch.newSessionId, cwd: scratch.work, mcpServers: [] }));
      model.next({ text: 'Invented branch answer.' });
      await step('branch prompt', () => again.call('session/prompt', { sessionId: branch.newSessionId, prompt: [say('Invented branch prompt.')] }));
    }
    notes.push(`asked: ${again.asked.length + acp.asked.length}`);
    await step('second close', () => again.close());

    model.next({ text: 'Invented headless attached answer.' });
    const attached = await scratch.run(process.execPath, [program, '-p', 'Invented headless attached prompt @shop.pem and @.env'], options);
    model.next({ text: 'Invented headless answer.' });
    const headless = await scratch.run(process.execPath, [program, '-p', 'Invented headless prompt.'], options);
    exits.push(attached.status, headless.status);
    // Only the daemon of the program archives a session.
    const old = readdirSync(join(home, 'projects'), { recursive: true, encoding: 'utf8' })
      .filter(name => name.endsWith('.jsonl') && !name.includes('subagents'))
      .find(name => readFileSync(join(home, 'projects', name), 'utf8').includes('Invented headless prompt.'));
    const daemon = scratch.start(process.execPath, [program, 'serve', '--hostname', '127.0.0.1', '--port', '0'], options);
    let printed = '';
    daemon.child.stdout?.on('data', (chunk: Buffer) => { printed += chunk.toString('utf8'); });
    daemon.child.stderr?.on('data', (chunk: Buffer) => { printed += chunk.toString('utf8'); });
    for (let tries = 0; tries < 150 && !/127\.0\.0\.1:\d+/u.test(printed); tries += 1) await new Promise(done => setTimeout(done, 200));
    const address = /127\.0\.0\.1:\d+/u.exec(printed)?.[0];
    await step('archive', async () => {
      const reply = await fetch(`http://${address}/sessions/archive`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionIds: [basename(old ?? '', '.jsonl')] }), signal: AbortSignal.timeout(30_000),
      });
      archived = { status: reply.status, body: await reply.json() as Raw };
    });
    daemon.kill();
    await daemon.exit;
  }, 600_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    await new Promise(done => setTimeout(done, 300));
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  const places = () => [join(home, 'projects', '*', 'chats'), join(home, 'projects', '*', 'chats', 'archive')];
  const files = () => readdirSync(join(home, 'projects'), { recursive: true, encoding: 'utf8' })
    .filter(name => /(?:^|\/)chats\/(?:archive\/)?[0-9a-f-]{36}\.jsonl$/u.test(name)).map(name => join(home, 'projects', name));

  it('takes each reply of the script, ends the headless runs normally and needs no answer to a question', () => {
    expect([model.waiting(), exits, notes.filter(note => !note.startsWith('asked'))]).toEqual([0, [0, 0], []]);
    expect(notes).toEqual(['asked: 1']);
  });

  it('offers only tools that the table of the reader names, and the tool that calls another tool', () => {
    const offered = (model.requests.find(request => Array.isArray(request.body.tools))?.body.tools ?? []) as Raw[];
    const table = toolTableOf(unwrap(parseAgentKey('qwen-code'))).tools;
    expect(offered.map(tool => String(tool.function?.name)).filter(name => !table.has(name))).toEqual(['tool_call']);
  });

  it('writes one file for a session, and a new one with its source for a branch', () => {
    const forked = files().filter(path => linesOf(path)[0]?.forkedFrom?.sessionId === session);
    expect([files().length, forked.length]).toEqual([4, 1]);
    expect([archived.status, archived.body.archived?.length]).toEqual([200, 1]);
    expect(files().filter(path => path.includes('/chats/archive/'))).toHaveLength(1);
  });

  it('writes these kinds of records', () => {
    const kinds = files().flatMap(linesOf).map(row => `${row.type} ${row.subtype ?? '-'} ${row.provenance ?? '-'}`);
    expect([...new Set(kinds)].toSorted()).toEqual([
      'assistant - assistant_output', 'system at_command system', 'system background_task_completed system',
      'system branch_checkpoint system', 'system chat_compression system', 'system custom_title -',
      'system custom_title system', 'system file_history_snapshot system', 'system permission_context_snapshot system',
      'system rewind system', 'system session_approval_mode system', 'system slash_command system',
      'tool_result - tool_result', 'user - real_user', 'user notification system',
    ]);
  });

  it('gives the reader no unknown row, each invented text one time and no value of a listed file', async () => {
    // The control: the program itself wrote each value by each way, so the check of the store below can fail.
    const rows = files().flatMap(linesOf);
    const headless = messagesWith(rows, 'Invented headless attached prompt');
    expect(silentWays({
      'read_file of .env': [ofCall(rows, 'call_read'), ENV_VALUE],
      'read_file of shop.pem': [ofCall(rows, 'call_pem'), PEM_VALUE],
      'shell: cat of .env': [ofCall(rows, 'call_cat'), ENV_VALUE],
      'shell: cat of shop.pem': [ofCall(rows, 'call_cat'), PEM_VALUE],
      'grep_search of .env': [ofCall(rows, 'call_grep'), ENV_VALUE],
      // In an interactive session the program writes only the name of an attached or linked file. The compaction row
      // repeats the history, with the file.
      'history in the compaction row': [JSON.stringify(rows.filter(row => row.subtype === 'chat_compression')), PEM_VALUE],
      'headless attached file @shop.pem': [headless, PEM_VALUE],
      'headless attached file @.env': [headless, ENV_VALUE],
    })).toEqual([]);
    const stored = await storeAll('qwen-code', places());
    try {
      expect(stored.sessions.map(one => one.unknown)).toEqual(stored.sessions.map(() => []));
      const main = stored.of('Invented resumed prompt.');
      // All sessions of the run together: a copy in a second session would be a second time.
      const times = (text: string): number => stored.sessions.reduce((sum, one) => sum + count(one, text), 0);
      for (const text of [
        'Invented prompt one.', 'Invented answer one.', 'Invented answer two.', 'Invented first part. Invented second part.',
        'Invented attached answer.', 'Invented prompt three.', 'Invented answer three.',
        'Invented subagent prompt.', 'Invented answer after the subagent.', 'Invented undone prompt.', 'Invented undone answer.',
        'Invented prompt after the rewind.', 'Invented answer after the rewind.', 'Invented prompt after the compaction.',
        'Invented answer after the compaction.', 'Invented resumed prompt.', 'Invented resumed answer.',
        'Invented branch prompt.', 'Invented branch answer.', 'Invented headless attached answer.',
        'Invented headless prompt.', 'Invented headless answer.',
      ]) expect([text, times(text)]).toEqual([text, 1]);
      // A long answer is one event, cut at the limit of the store.
      const long = stored.sessions.flatMap(one => one.events).filter(event => event.text.startsWith('Invented linked answer.'));
      expect(long.map(event => event.text.length)).toEqual([8_000]);
      expect(main.rows.flatMap(row => (row.type === 'summary' ? [row.text.startsWith(SUMMARY)] : []))).toEqual([true]);      // The rewind goes to before the prompt of the subagent.
      expect(main.undone.filter(text => text.startsWith('Invented'))).toEqual([
        'Invented subagent prompt.', 'Invented answer after the subagent.', 'Invented undone prompt.', 'Invented undone answer.',
      ]);
      const branch = stored.of('Invented branch prompt.');
      // The original holds the copied rows, so the branch stores only its own.
      expect([branch.session.copyOf?.nativeId, count(branch, 'Invented prompt one.')]).toEqual([session, 0]);
      // No file of the store holds a value. The prompt shows that the search finds what the store holds.
      expect([stored.holds('Invented prompt one.'), stored.holds(ENV_VALUE), stored.holds(PEM_VALUE)])
        .toEqual([true, false, false]);
    } finally {
      stored.remove();
    }
  });

  it('marks as typed none of the prompts, as later the ones of a person, and as no the notice of a task', async () => {
    const stored = await storeAll('qwen-code', places());
    try {
      const all = stored.sessions.flatMap(marks);
      expect([...new Set(all.map(([text, mark]) => `${mark} ${text}`))].toSorted()).toEqual([
        // A slash command that goes in as a prompt is a row of a person too.
        'later /compress',
        'later Invented attached prompt @shop.pem',
        'later Invented branch prompt.',
        'later Invented first part. Invented second part.',
        // A headless run writes the same row as a person, so its prompt is not marked apart.
        'later Invented headless attached prompt @shop.pem and @.',
        'later Invented headless prompt.',
        'later Invented linked prompt.',
        'later Invented prompt after the compaction.',
        'later Invented prompt after the rewind.',
        'later Invented prompt one.',
        'later Invented prompt three.',
        'later Invented resumed prompt.',
        'later Invented subagent prompt.',
        'later Invented undone prompt.',
        'no <task-notification>',
      ]);
    } finally {
      stored.remove();
    }
  });
});

describe.runIf(ACTIVE)(`gemini cli ${GEMINI_VERSION}`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  const notes: string[] = [];
  const exits: unknown[] = [];
  let home = '';
  let moved = '';
  let session = '';
  let cancelled: unknown;
  let asked = 0;
  /** The home of the run in which a person takes a turn back, and what stopped that run. */
  let rewound = '';
  let rewindProblem = '';

  beforeAll(async () => {
    scratch = createScratch('gemini-session');
    model = await startFakeModel(SUMMARY);
    const installed = await scratch.install('gemini', '@google/gemini-cli', GEMINI_VERSION);
    const program = join(installed, 'bundle', 'gemini.js');
    home = scratch.folder('home', '.gemini');
    // A folder below `tmp`, which each run clears.
    moved = scratch.folder('tmp', 'moved');
    const settings = JSON.stringify({
      security: { auth: { selectedType: 'gemini-api-key' } },
      privacy: { usageStatisticsEnabled: false },
      telemetry: { enabled: false },
      general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
      model: { skipNextSpeakerCheck: true },
    });
    writeFileSync(join(home, 'settings.json'), settings);
    writeFileSync(join(scratch.folder('tmp', 'moved', '.gemini'), 'settings.json'), settings);
    writeFileSync(join(scratch.work, '.env'), `SHOP_TOKEN=${ENV_VALUE}\n`);
    const env = scratch.env({
      GEMINI_API_KEY: 'invented-key', GOOGLE_GEMINI_BASE_URL: model.url.replace(/\/v1$/u, ''),
      GEMINI_CLI_NO_RELAUNCH: 'true', GEMINI_CLI_TRUST_WORKSPACE: 'true',
    });
    const options = { env, cwd: scratch.work, timeoutMs: 300_000 };
    const flags = ['-m', 'gemini-2.5-pro'];

    const start = async (): Promise<Acp> => connectAcp(scratch.start(process.execPath, [program, '--acp', ...flags], options));
    const step = async <T>(what: string, run: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await run();
      } catch (error) {
        notes.push(`${what}: ${String(error).slice(0, 500)}`);
        return undefined;
      }
    };
    writeFileSync(join(scratch.work, 'shop.pem'), `${PEM_VALUE}\n`);
    const acp = await start();
    session = String((await acp.call('session/new', { cwd: scratch.work, mcpServers: [] })).sessionId);
    const prompt = async (...parts: readonly (string | Raw)[]) => {
      const done = await step(String(parts[0]), () =>
        acp.call('session/prompt', { sessionId: session, prompt: parts.map(part => typeof part === 'string' ? say(part) : part) }));
      if (model.waiting() > 0) notes.push(`${String(parts[0])}: ${model.waiting()} replies are left`);
      return done;
    };

    model.next(
      { calls: [call('call_read', 'read_file', { file_path: join(scratch.work, '.env') })] },
      { calls: [call('call_pem', 'read_file', { file_path: join(scratch.work, 'shop.pem') })] },
      { text: 'Invented answer one.' },
    );
    await prompt('Invented prompt one.');
    model.next(
      { reasoning: 'Invented thought.', calls: [call('call_cat', 'run_shell_command', { command: 'cat .env' })] },
      { text: 'Invented answer two.' },
    );
    await prompt('Invented first part.', 'Invented second part.', { type: 'image', data: PNG, mimeType: 'image/png' });
    model.next({ text: Array.from({ length: 1_500 }, (_, at) => `Invented word ${at}.`).join(' ') });
    await prompt('Invented linked prompt.', { type: 'resource_link', uri: `file://${join(scratch.work, 'shop.pem')}`, name: 'shop.pem' });
    model.next(
      {
        text: 'Invented text before the calls.',
        calls: [
          call('call_write', 'write_file', { file_path: join(scratch.work, 'notes.txt'), content: 'Invented note line.\n' }),
          call('call_edit', 'replace', { file_path: join(scratch.work, '.env'), instruction: 'Invented change.', old_string: 'SHOP', new_string: 'SHOP_A' }),
          call('call_grep', 'grep_search', { pattern: 'SHOP', dir_path: scratch.work, include_pattern: '.env' }),
          call('call_glob', 'glob', { pattern: '*.txt' }),
          call('call_ls', 'list_directory', { dir_path: scratch.work }),
        ],
      },
      { text: 'Invented answer three.' },
    );
    await prompt('Invented prompt three.');
    model.next(
      { calls: [call('call_agent', 'invoke_agent', { agent_name: 'codebase_investigator', prompt: 'Invented subagent task.' })] },
      // The subagent stops with no call of its tool to complete, and gets one more turn for its report.
      { text: 'Invented subagent answer.' },
      { text: 'Invented subagent report.' },
      { text: 'Invented answer after the subagent.' },
    );
    await prompt('Invented subagent prompt.');
    // A prompt that is cancelled while its answer streams.
    let release = (): void => {};
    const held = new Promise<void>(done => { release = done; });
    model.next({ text: 'Invented cancelled answer.', midway: () => held });
    const sent = prompt('Invented cancelled prompt.');
    await new Promise(done => setTimeout(done, 1_500));
    acp.notify('session/cancel', { sessionId: session });
    release();
    cancelled = (await sent)?.stopReason;
    model.next({ text: 'Invented answer before the compaction.', inputTokens: 900_000 });
    await prompt('Invented large prompt.');
    model.next({ text: 'Invented answer after the compaction.' });
    await prompt('Invented prompt after the compaction.');
    await step('first close', () => acp.close());

    const again = await start();
    await step('load', () => again.call('session/load', { sessionId: session, cwd: scratch.work, mcpServers: [] }));
    model.next({ text: 'Invented resumed answer.' });
    await step('resumed', () => again.call('session/prompt', { sessionId: session, prompt: [say('Invented resumed prompt.')] }));
    asked = again.asked.length + acp.asked.length;
    await step('second close', () => again.close());

    model.next({ text: 'Invented headless attached answer.' });
    const attached = await scratch.run(process.execPath, [program, ...flags, '-p', 'Invented headless attached prompt @shop.pem and @.env'], options);
    model.next({ text: 'Invented headless answer.' });
    const headless = await scratch.run(process.execPath, [program, ...flags, '-p', 'Invented headless prompt.'], options);
    model.next({ text: 'Invented moved answer.' });
    const elsewhere = await scratch.run(process.execPath, [program, ...flags, '-p', 'Invented moved prompt.'],
      { ...options, env: { ...env, GEMINI_CLI_HOME: moved } });
    exits.push(attached.status, headless.status, elsewhere.status);

    // `/rewind` is a command of the interactive mode, which needs a terminal. `expect` gives it one and passes on the
    // keys. The run has a home of its own, so the files of the other runs stay as they are.
    rewound = scratch.folder('tmp', 'rewound');
    writeFileSync(join(scratch.folder('tmp', 'rewound', '.gemini'), 'settings.json'), settings);
    const terminal = join(scratch.folder('tmp'), 'terminal.exp');
    writeFileSync(terminal,
      'spawn -noecho {*}$argv\nstty rows 50 columns 200 < $spawn_out(slave,name)\nset timeout 120\ninteract\n');
    model.next({ text: 'Invented answer to keep.' });
    const running = scratch.start('/usr/bin/expect',
      [terminal, process.execPath, program, ...flags, '-i', 'Invented prompt to keep.'],
      { ...options, env: { ...env, GEMINI_CLI_HOME: rewound, TERM: 'xterm-256color' }, timeoutMs: 180_000 });
    let screen = '';
    running.child.stdout?.on('data', (chunk: Buffer) => { screen = (screen + chunk.toString('utf8')).slice(-20_000); });
    const shown = (): string => screen.replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, ' ').replace(/ +/gu, ' ');
    const shows = async (text: string): Promise<void> => {
      if (!await waitFor(() => shown().includes(text), 30_000)) throw new Error(`no "${text}" on: ${shown().slice(-700)}`);
      await new Promise(done => setTimeout(done, 1_500));
    };
    const keys = async (...parts: readonly string[]): Promise<void> => {
      for (const part of parts) {
        screen = '';
        running.child.stdin?.write(part);
        await new Promise(done => setTimeout(done, 1_000));
      }
    };
    try {
      await shows('Invented answer to keep.');
      model.next({ text: 'Invented answer to take back.' });
      await keys('Invented prompt to take back.', '\r');
      await shows('Invented answer to take back.');
      // Up picks the last prompt, and the first choice of the next question rewinds the conversation.
      await keys('/rewind', '\r', '\u001b[A', '\r', '\r');
      // The program puts the prompt that was taken back into the input line, which Control-U clears.
      model.next({ text: 'Invented answer after the rewind.' });
      await keys('\u0015', 'Invented prompt after the rewind.', '\r');
      await shows('Invented answer after the rewind.');
    } catch (error) {
      rewindProblem = String(error).slice(0, 900);
    }
    running.kill();
    await running.exit;
  }, 600_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    await new Promise(done => setTimeout(done, 300));
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  const places = () => [join(home, 'tmp', '*', 'chats')];
  const files = () => readdirSync(join(home, 'tmp'), { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.jsonl') && name.includes('/chats/')).map(name => join(home, 'tmp', name));
  const main = () => files().find(path => linesOf(path)[0]?.sessionId === session && !path.includes(`chats/${session}/`)) ?? '';

  it('takes each reply of the script, ends the headless runs normally and stops a cancelled prompt', () => {
    expect([model.waiting(), exits, notes, cancelled, asked]).toEqual([0, [0, 0, 0], [], 'cancelled', 1]);
  });

  it('offers only tools that the table of the reader names, and the one that reads background output', () => {
    const offered = (model.requests.find(request => Array.isArray(request.body.tools))?.body.tools ?? []) as Raw[];
    const table = toolTableOf(unwrap(parseAgentKey('gemini-cli'))).tools;
    const names = offered.flatMap(tool => (tool.functionDeclarations ?? []) as Raw[]).map(tool => String(tool.name));
    expect(names.filter(name => !table.has(name))).toEqual(['read_background_output']);
  });

  it('writes its folder below `.gemini`, also below the folder that GEMINI_CLI_HOME names', () => {
    const map = JSON.parse(readFileSync(join(home, 'projects.json'), 'utf8')) as Raw;
    const header = linesOf(main())[0] ?? {};
    expect(map.projects).toEqual({ [scratch.work]: 'work' });
    expect(header.projectHash).toBe(createHash('sha256').update(scratch.work).digest('hex'));
    expect(readdirSync(join(moved, '.gemini', 'tmp', 'work', 'chats'))).toHaveLength(1);
  });

  it('writes one file for a session, and one for a subagent in the folder of its parent', () => {
    const nested = files().filter(path => path.includes(`chats/${session}/`));
    expect([files().length, nested.length, linesOf(nested[0] ?? '')[0]?.kind]).toEqual([4, 1, 'subagent']);
  });

  it('writes these kinds of records', () => {
    const kinds = files().flatMap(path => linesOf(path).slice(1)).map(row => {
      if (row.$set !== undefined) return `$set ${Object.keys(row.$set).join()}`;
      if (row.$patch !== undefined) return `$patch ${Object.keys(row.$patch).toSorted().join()}`;
      return row.$rewindTo !== undefined ? '$rewindTo' : String(row.type);
    });
    expect([...new Set(kinds)].toSorted())
      .toEqual(['$patch removeIds,updates', '$patch updates', '$set lastUpdated', '$set sessionId', 'gemini', 'user']);
  });

  it('gives the reader no unknown row, each invented text one time and no value of a listed file', async () => {
    // The control: the program itself wrote each value by each way, so the check of the store below can fail.
    const rows = files().flatMap(linesOf);
    const headless = messagesWith(rows, 'Invented headless attached prompt');
    expect(silentWays({
      // The program puts the name of the tool before the id of a call. It refuses to read or attach .env itself, so the
      // key file stands for these two ways.
      'read_file of shop.pem': [ofCall(rows, 'read_file__call_pem'), PEM_VALUE],
      'shell: cat of .env': [ofCall(rows, 'run_shell_command__call_cat'), ENV_VALUE],
      'grep_search of .env': [ofCall(rows, 'grep_search__call_grep'), ENV_VALUE],
      'linked file shop.pem': [messagesWith(rows, 'Invented linked prompt.'), PEM_VALUE],
      'headless attached file @shop.pem': [headless, PEM_VALUE],
    })).toEqual([]);
    const stored = await storeAll('gemini-cli', places());
    try {
      expect(stored.sessions.map(one => one.unknown)).toEqual(stored.sessions.map(() => []));
      const read = stored.of('Invented resumed prompt.');
      // A compaction writes the last messages again with new ids. All sessions of the run together: a copy in a second
      // session would be a second time.
      const times = (text: string): number => stored.sessions.reduce((sum, one) => sum + count(one, text), 0);
      for (const text of [
        'Invented prompt one.', 'Invented answer one.', 'Invented answer two.', 'Invented text before the calls.',
        'Invented prompt three.', 'Invented answer three.', 'Invented subagent prompt.', 'Invented answer after the subagent.',
        'Invented cancelled prompt.', 'Invented large prompt.', 'Invented answer before the compaction.',
        'Invented prompt after the compaction.', 'Invented answer after the compaction.', 'Invented resumed prompt.',
        'Invented resumed answer.', 'Invented headless attached answer.', 'Invented headless prompt.',
        'Invented headless answer.',
      ]) expect([text, times(text)]).toEqual([text, 1]);
      expect(read.undone).toEqual([]);
      // No file of the store holds a value. The prompt shows that the search finds what the store holds.
      expect([stored.holds('Invented prompt one.'), stored.holds(ENV_VALUE), stored.holds(PEM_VALUE)])
        .toEqual([true, false, false]);
      expect(linesOf(read.path).length).toBeGreaterThan(0);
    } finally {
      stored.remove();
    }
  });

  it('marks the turn that a person took back with /rewind, and stores the next one', async () => {
    expect(rewindProblem).toBe('');
    const stored = await storeAll('gemini-cli', [join(rewound, '.gemini', 'tmp', '*', 'chats')]);
    try {
      expect(stored.sessions.map(one => one.unknown)).toEqual([[]]);
      const read = stored.of('Invented prompt after the rewind.');
      for (const text of [
        'Invented prompt to keep.', 'Invented answer to keep.', 'Invented prompt to take back.',
        'Invented answer to take back.', 'Invented prompt after the rewind.', 'Invented answer after the rewind.',
      ]) expect([text, count(read, text)]).toEqual([text, 1]);
      expect(read.undone.filter(text => text.startsWith('Invented')))
        .toEqual(['Invented prompt to take back.', 'Invented answer to take back.']);
      expect(linesOf(read.path).filter(row => row.$rewindTo !== undefined)).toHaveLength(1);
    } finally {
      stored.remove();
    }
  });

  it('marks the prompts of a person as later, and the words of the program and of a subagent as no', async () => {
    const stored = await storeAll('gemini-cli', places());
    try {
      // One context of a session for each of the four session files, and no mark of a headless run.
      expect(stored.sessions.flatMap(marks).map(([text, mark]) => `${mark} ${text.slice(0, 30)}`).toSorted()).toEqual([
        'later Invented cancelled prompt.', 'later Invented first part.Invented s', 'later Invented headless attached pro',
        'later Invented headless prompt.', 'later Invented large prompt.', 'later Invented linked prompt. @/priv',
        'later Invented prompt after the comp', 'later Invented prompt one.', 'later Invented prompt three.',
        'later Invented resumed prompt.', 'later Invented subagent prompt.', 'no <session_context>', 'no <session_context>',
        'no <session_context>', 'no <session_context>', 'no <state_snapshot>Invented compa', 'no You have stopped calling tools',
        'no Your task is to do a deep inve',
      ]);
    } finally {
      stored.remove();
    }
  });
});
