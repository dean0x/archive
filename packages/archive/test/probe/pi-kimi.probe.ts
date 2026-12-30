import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, join, relative } from 'node:path';
import { parseAgentKey } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Running, Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { linearRunner } from '../../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelCall } from '../../../../tests/helpers/fake-model.js';
import { storedEvents } from '../../../../tests/helpers/session-capture.js';
import { ingestSession } from '../../src/agents/ingest.js';
import { piSessionId, piSource } from '../../src/agents/pi.js';
import { AGENT_READERS, LIST_LIMITS } from '../../src/agents/readers.js';
import type { AgentReader } from '../../src/agents/readers.js';
import { toolTableOf } from '../../src/agents/tools.js';
import { checkActiveProject } from '../../src/project.js';
import { LISTED_FILE_DROP } from '../../src/redact/secret-files.js';
import { readSideFile } from '../../src/store/agent-file.js';
import { findHeader } from '../../src/store/headers.js';
import { pathsForHeader } from '../../src/store/paths.js';
import { repairAtStart } from '../../src/store/repair.js';
import { readState } from '../../src/store/state.js';

// An opt-in probe of the real Pi and Kimi Code programs. It runs only with ARCHIVE_PROOF=1. It installs one exact
// version of each into a scratch folder, runs one invented session against a model server on this machine, and reads the
// session files, also with the reader of the product. Each test states a fact that such a run showed. All text is
// invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const PI_VERSION = '1.12.0';
const KIMI_VERSION = '2.11.0';
const ENV_VALUE = 'invented-value-123';
const MODEL = 'invented-model';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const WAIT_MS = 60_000;

type Raw = Readonly<Record<string, any>>;

const call = (id: string, name: string, args: Raw): ModelCall => ({ id, name, args: JSON.stringify(args) });
const linesOf = (path: string): Raw[] => readFileSync(path, 'utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Raw);
const filesBelow = (folder: string, end: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' })
  .filter(name => name.endsWith(end)).toSorted().map(name => join(folder, name));

/** The RPC lines of one Pi process. Each wait has a time limit. */
function connect(running: Running) {
  const seen: Raw[] = [];
  let rest = '';
  let sent = 0;
  let wake = (): void => {};
  let problems = '';
  running.child.stderr?.on('data', (chunk: Buffer) => {
    problems = (problems + chunk.toString('utf8')).slice(-600);
  });
  running.child.stdout?.on('data', (chunk: Buffer) => {
    const lines = (rest + chunk.toString('utf8')).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) if (line.startsWith('{')) seen.push(JSON.parse(line) as Raw);
    wake();
  });
  const until = (from: number, matches: (message: Raw) => boolean, what: string): Promise<Raw> =>
    new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`no ${what}: ${JSON.stringify(seen.slice(-3)).slice(0, 900)} ${problems}`)), WAIT_MS);
      wake = (): void => {
        const found = seen.slice(from).find(matches);
        if (found === undefined) return;
        clearTimeout(timer);
        done(found);
      };
      wake();
    });
  const send = async (command: Raw): Promise<Raw> => {
    const id = `req-${sent += 1}`;
    const from = seen.length;
    running.child.stdin?.write(`${JSON.stringify({ id, ...command })}\n`);
    const answer = await until(from, message => message.type === 'response' && message.id === id, String(command.type));
    if (answer.success !== true) throw new Error(`${String(command.type)} failed: ${String(answer.error)}`);
    return answer.data ?? {};
  };
  /** Send a command that starts a run, and wait until Pi will not continue. */
  const run = async (command: Raw): Promise<void> => {
    const from = seen.length;
    await send(command);
    await until(from, message => message.type === 'agent_settled', `end of ${String(command.message ?? command.type)}`);
  };
  return {
    send, run,
    close: async () => {
      running.child.stdin?.end();
      return running.exit;
    },
  };
}

const EXTENSION = `export default function (pi) {
  pi.registerCommand('two', {
    description: 'Send one prompt of two text parts',
    handler: async () => {
      pi.sendUserMessage([{ type: 'text', text: 'Invented first part.' }, { type: 'text', text: 'Invented second part.' }]);
    },
  });
  pi.registerCommand('goto', {
    description: 'Move the leaf to an entry',
    handler: async (args, ctx) => { await ctx.navigateTree(args.trim(), { summarize: false }); },
  });
  pi.registerCommand('summed', {
    description: 'Move the leaf to an entry and summarize the branch that is left',
    handler: async (args, ctx) => { await ctx.navigateTree(args.trim(), { summarize: true }); },
  });
  pi.registerCommand('extra', {
    description: 'Write the entries of an extension',
    handler: async (args) => {
      pi.appendEntry('invented-state', { count: 1 });
      pi.setLabel(args.trim(), 'invented-label');
      pi.setSessionName('Invented session name');
      pi.sendMessage({ customType: 'invented-note', content: 'Invented injected note.', display: true });
    },
  });
}
`;

/** A free port of this machine. */
const freePort = (): Promise<number> => new Promise((done, fail) => {
  const probe = createServer();
  probe.on('error', fail);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => done(port));
  });
});

const pause = () => new Promise(done => setTimeout(done, 100));

/** The first line of JSON that a process writes. */
const firstJson = (running: Running): Promise<Raw> => new Promise((done, fail) => {
  let seen = '';
  const timer = setTimeout(() => fail(new Error(`the server did not start: ${seen.slice(-600)}`)), WAIT_MS);
  const take = (chunk: Buffer): void => {
    seen += chunk.toString('utf8');
    const line = seen.split('\n').slice(0, -1).find(one => one.startsWith('{'));
    if (line === undefined) return;
    clearTimeout(timer);
    done(JSON.parse(line) as Raw);
  };
  running.child.stdout?.on('data', take);
  running.child.stderr?.on('data', take);
});

/** The local server of one Kimi Code process. A permission request of a tool is answered one at a time. */
async function connectKimi(scratch: Scratch, program: string, env: NodeJS.ProcessEnv) {
  const port = await freePort();
  const running = scratch.start(process.execPath, [program, 'web', '--json', '--no-open', '--port', String(port)],
    { env, cwd: scratch.work, timeoutMs: 240_000 });
  const ready = await firstJson(running);
  const token = String(ready.token ?? ready.data?.token);
  const send = async (method: string, path: string, body?: Raw): Promise<any> => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method, signal: AbortSignal.timeout(WAIT_MS),
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = await response.json() as Raw;
    if (answer.code !== 0) throw new Error(`${method} ${path}: ${JSON.stringify(answer).slice(0, 700)}`);
    return answer.data;
  };
  /** Wait until the session is idle, and approve what a tool asks on the way. */
  const settle = async (session: string): Promise<void> => {
    let idle = 0;
    let last: Raw = {};
    for (let round = 0; round < 300; round += 1) {
      await pause();
      last = await send('GET', `/sessions/${session}`);
      if (last.pending_interaction !== 'none') {
        const waiting = await send('GET', `/sessions/${session}/interactions`);
        for (const item of waiting.items as Raw[]) {
          await send('POST', `/sessions/${session}/interactions/${item.interaction_id}`, { kind: 'approval', decision: 'approved' });
        }
      }
      idle = last.activity === 'idle' && last.pending_interaction === 'none' ? idle + 1 : 0;
      if (idle >= 5) return;
    }
    throw new Error(`the session did not become idle: ${JSON.stringify(last).slice(0, 900)}`);
  };
  return {
    send, settle,
    prompt: async (session: string, text: string): Promise<void> => {
      await send('POST', `/sessions/${session}/prompts`, { content: [{ type: 'text', text }] });
      await settle(session);
    },
    close: async () => {
      running.kill();
      return running.exit;
    },
  };
}

describe.runIf(ACTIVE)(`kimi code ${KIMI_VERSION}`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  let home = '';
  const exits: (number | null)[] = [];

  beforeAll(async () => {
    scratch = createScratch('kimi-session');
    model = await startFakeModel('Invented side answer.');
    const installed = await scratch.install('kimi', '@moonshot-ai/kimi-code', KIMI_VERSION);
    const program = join(installed, 'dist', 'main.mjs');
    home = scratch.folder('home', '.kimi-code');
    writeFileSync(join(home, 'config.toml'), [
      'default_model = "fake/invented-model"', 'telemetry = false',
      '[providers.fake]', 'type = "openai"', `base_url = "${model.url}"`, 'api_key = "invented-key"',
      '[models."fake/invented-model"]', 'provider = "fake"', `model = "${MODEL}"`, 'max_context_size = 100000',
      'capabilities = ["image_in", "tool_use"]', '',
    ].join('\n'));
    writeFileSync(join(scratch.work, '.env'), `SHOP_TOKEN=${ENV_VALUE}\n`);
    const skill = scratch.folder('home', '.kimi-code', 'skills', 'invented');
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: invented\ndescription: An invented skill.\n---\n\nInvented skill body.\n');
    const env = scratch.env({ KIMI_CODE_HOME: home });

    const kimi = await connectKimi(scratch, program, env);
    const session = String((await kimi.send('POST', '/sessions', { metadata: { cwd: scratch.work } })).id);
    model.next(
      { calls: [call('call_read', 'Read', { path: join(scratch.work, '.env') })] },
      { text: 'Invented answer one.' },
    );
    await kimi.prompt(session, 'Invented prompt one.');
    model.next(
      {
        calls: [
          call('call_cat', 'Bash', { command: 'cat .env' }),
          call('call_write', 'Write', { path: join(scratch.work, 'notes.txt'), content: 'Invented note line.\n' }),
          call('call_edit', 'Edit', { path: join(scratch.work, '.env'), old_string: 'SHOP', new_string: 'SHOP_A' }),
          call('call_grep', 'Grep', { pattern: 'SHOP', path: join(scratch.work, '.env') }),
          call('call_glob', 'Glob', { pattern: '*.txt' }),
        ],
      },
      { text: 'Invented answer two.' },
    );
    await kimi.prompt(session, 'Invented prompt two.');
    model.next({ text: 'Invented undone answer.' });
    await kimi.prompt(session, 'Invented undone prompt.');
    const turns = (await kimi.send('GET', `/sessions/${session}/agents/main/turns`)).turns as Raw[];
    await kimi.send('POST', `/sessions/${session}:undo`, { turn_id: turns.at(-1)?.turn_id });
    await kimi.settle(session);
    model.next({ text: 'Invented answer after the undo.' });
    await kimi.prompt(session, 'Invented prompt after the undo.');
    model.next(
      { calls: [call('call_agent', 'Agent', { prompt: 'Invented subagent task.', description: 'Invented task' })] },
      { text: 'Invented subagent answer. '.repeat(20) },
      { text: 'Invented answer after the subagent.' },
    );
    await kimi.prompt(session, 'Invented subagent prompt.');
    model.next({ text: 'Invented skill answer.' });
    await kimi.send('POST', `/sessions/${session}/skills/invented:activate`, { args: 'Invented skill argument.' });
    await kimi.settle(session);
    model.next({ text: 'Invented picture answer.' });
    await kimi.send('POST', `/sessions/${session}/prompts`, {
      content: [
        { type: 'text', text: 'Invented first part.' }, { type: 'text', text: 'Invented second part.' },
        { type: 'image', source: { kind: 'base64', media_type: 'image/png', data: PNG } },
      ],
    });
    await kimi.settle(session);
    await kimi.send('POST', `/sessions/${session}:compact`, {});
    await kimi.settle(session);
    model.next({ text: 'Invented answer after the compaction.' });
    await kimi.prompt(session, 'Invented prompt after the compaction.');
    const forked = String((await kimi.send('POST', `/sessions/${session}:fork`, {})).id);
    model.next({ text: 'Invented fork answer.' });
    await kimi.prompt(forked, 'Invented fork prompt.');
    await kimi.close();

    const headless = async (...args: string[]) => {
      exits.push((await scratch.run(process.execPath, [program, ...args], { env, cwd: scratch.work, timeoutMs: 120_000 })).status);
    };
    model.next({ text: 'Invented resumed answer.' });
    await headless('-S', session, '-p', 'Invented resumed prompt.');
    model.next({ text: 'Invented headless answer.' });
    await headless('-p', 'Invented headless prompt.');
    const codex = scratch.folder('home', '.codex', 'sessions', '2026', '12', '30');
    const imported = '01a2c23b-2c5c-7af0-8aa7-972114b97c4e';
    const row = (type: string, payload: Raw) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload });
    writeFileSync(join(codex, `rollout-2026-12-30T09-00-00-${imported}.jsonl`), [
      row('session_meta', {
        id: imported, timestamp: new Date().toISOString(), cwd: scratch.work, originator: 'codex_cli', source: 'cli',
        cli_version: '0.180.0',
      }),
      row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Invented imported prompt.' }] }),
      row('event_msg', { type: 'user_message', message: 'Invented imported prompt.' }),
      row('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Invented imported answer.' }] }),
      row('event_msg', { type: 'agent_message', message: 'Invented imported answer.' }),
      '',
    ].join('\n'));
    await headless('import-sessions');
  }, 600_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    await new Promise(done => setTimeout(done, 300));
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  const listed = () => {
    const reader = AGENT_READERS.find(one => one.agent === 'kimi-code') as AgentReader;
    return { reader, sessions: unwrap(reader.list([join(home, 'sessions')], LIST_LIMITS)).sessions };
  };

  it('ends the resume and the headless run normally, and does not import without a terminal', () => {
    expect([exits.slice(0, 2), exits[2] === 0, model.waiting()]).toEqual([[0, 0], false, 0]);
  });

  it('offers each tool that the table of the reader names', () => {
    const offered = (model.requests.find(request => Array.isArray(request.body.tools))?.body.tools ?? []) as Raw[];
    expect(offered.map(tool => String(tool.function?.name)))
      .toEqual(expect.arrayContaining([...toolTableOf(unwrap(parseAgentKey('kimi-code'))).tools.keys()]));
  });

  it('writes a folder for each session, with a file for the main agent and one for each subagent', () => {
    const files = listed().sessions.map(session => session.files.map(file => file.name).join());
    expect(files.toSorted()).toEqual(['main', 'main,agent-agent-0.jsonl', 'main,agent-agent-0.jsonl']);
    const states = listed().sessions.map(session => join(session.files[0]?.path ?? '', '..', '..', '..', 'state.json'));
    expect(states.map(path => (JSON.parse(readFileSync(path, 'utf8')) as Raw).version)).toEqual([2, 2, 2]);
    expect(linesOf(join(home, 'session_index.jsonl')).map(row => row.workDir)).toEqual([0, 1, 2].map(() => scratch.work));
  });

  it('writes these record types', () => {
    const rows = filesBelow(join(home, 'sessions'), 'wire.jsonl').flatMap(linesOf);
    expect([...new Set(rows.map(row => String(row.type)))].toSorted()).toEqual([
      'agent.switched', 'changeNotifier.snapshot', 'context.append_loop_event', 'context.append_message',
      'context.apply_compaction', 'context.undo', 'context.undone', 'environment.set_binding', 'file_history.checkpoint',
      'file_history.tracked', 'forked', 'full_compaction.begin', 'full_compaction.complete', 'interaction.request',
      'interaction.resolved', 'llm.tools_snapshot', 'metadata', 'permission.record_approval_result',
      'permission.set_mode', 'plugin.session_start', 'profile.bind', 'prompt.completed', 'subagent.completed',
      'subagent.spawned', 'subagent.started', 'tool_select.initialized', 'tools.settled', 'turn.ended', 'turn.prompt',
      'usage.record',
    ]);
  });

  it('gives the reader no unknown row, each invented text one time and no value of .env', async () => {
    const project = unwrap(checkActiveProject(initializedRoot()));
    unwrap(repairAtStart(project));
    try {
      const key = Buffer.from(unwrap(readState(project)).hmac_key, 'hex');
      const { reader, sessions } = listed();
      const readInto = async (first: string) => {
        const found = sessions.find(one => linesOf(one.files[0]?.path ?? '')
          .some(row => JSON.stringify(row.message ?? '').includes(first)));
        if (found === undefined) throw new Error(`no session with ${first}`);
        const source = unwrap(reader.source(found, key));
        const made = unwrap(await ingestSession(project, source, { runner: linearRunner }));
        const paths = unwrap(pathsForHeader(unwrap(findHeader(project, made.sessionId))));
        const side = unwrap(readSideFile(project, paths));
        if (side.state !== 'known') throw new Error(`side file is ${side.state}`);
        return { session: source.session, side: side.side, events: storedEvents(project, made.sessionId) };
      };
      // The fork holds the first prompt too, so the main session is read first.
      const main = await readInto('Invented resumed prompt.');
      const fork = await readInto('Invented fork prompt.');
      const single = await readInto('Invented headless prompt.');
      type Read = typeof main;
      const count = (read: Read, text: string) => read.events.filter(event => event.text === text).length;
      const undone = main.events.filter(event => main.side.undone.some(([from, to]) => event.seq >= from && event.seq <= to));

      expect([main.side.unknown, fork.side.unknown, single.side.unknown]).toEqual([[], [], []]);
      for (const text of [
        'Invented prompt one.', 'Invented answer one.', 'Invented answer two.', 'Invented undone prompt.',
        'Invented prompt after the undo.', 'Invented subagent prompt.', 'Invented subagent task.',
        'Invented answer after the subagent.', 'Invented skill answer.', 'Invented first part.Invented second part.',
        'Invented picture answer.', 'Invented prompt after the compaction.', 'Invented resumed prompt.',
      ]) expect(count(main, text), text).toBe(1);
      expect(undone.map(event => event.text)).toEqual(['Invented undone prompt.', 'Invented undone answer.']);
      expect(main.events.find(event => event.text === 'Invented subagent task.')?.agent).toBe('sub:agent-0');
      expect(main.events.filter(event => event.kind === 'summary')).toHaveLength(1);
      expect(fork.session.copyOf).toEqual({ agent: 'kimi-code', nativeId: main.session.nativeId });
      expect(count(fork, 'Invented prompt one.')).toBe(0);
      expect(count(fork, 'Invented fork prompt.')).toBe(1);
      expect(main.side.prompts.map(([, , mark]) => mark)).toContain('later');
      expect(main.side.prompts.map(([, , mark]) => mark)).not.toContain('typed');
      expect(count(single, 'Invented headless prompt.')).toBe(1);
      expect([main, fork, single].flatMap(read => read.events).filter(event => event.text.includes(ENV_VALUE))).toEqual([]);
    } finally {
      rmSync(project.root, { recursive: true });
    }
  });
});

describe.runIf(ACTIVE)(`pi ${PI_VERSION}`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  let sessions = '';
  let main = '';
  let forked = '';
  let attached = '';
  const exits: (number | null)[] = [];

  beforeAll(async () => {
    scratch = createScratch('pi-session');
    model = await startFakeModel('Invented side answer.');
    const installed = await scratch.install('pi', '@earendil-works/pi-coding-agent', PI_VERSION);
    // The programs run with the Node of this test: the scratch PATH holds the system folders only.
    const program = join(installed, 'dist', 'bundle', 'cli.js');
    const home = scratch.folder('home', '.pi', 'agent');
    writeFileSync(join(home, 'models.json'), JSON.stringify({
      providers: {
        fake: {
          baseUrl: model.url, api: 'openai-completions', apiKey: 'invented-key',
          models: [{ id: MODEL, input: ['text', 'image'], reasoning: true }],
        },
      },
    }));
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
    const skill = scratch.folder('home', '.pi', 'agent', 'skills', 'invented');
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: invented\ndescription: An invented skill.\n---\n\nInvented skill body.\n');
    const extension = join(scratch.folder('tmp', 'extension'), 'probe.js');
    writeFileSync(extension, EXTENSION);
    writeFileSync(join(scratch.work, '.env'), `SHOP_TOKEN=${ENV_VALUE}\n`);
    const env = scratch.env({ PI_CODING_AGENT_DIR: home, PI_OFFLINE: '1', PI_TELEMETRY: '0' });
    const options = { env, cwd: scratch.work, timeoutMs: 180_000 };
    const flags = [
      '--provider', 'fake', '--model', MODEL, '--tools', 'read,bash,edit,write,grep,find,ls', '-e', extension,
    ];
    sessions = join(home, 'sessions');

    const pi = connect(scratch.start(process.execPath, [program, '--mode', 'rpc', ...flags], options));
    const entries = async (): Promise<Raw[]> => (await pi.send({ type: 'get_entries' })).entries as Raw[];
    const leaf = async (): Promise<string> => String((await entries()).at(-1)?.id);

    model.next(
      { reasoning: 'Invented thought.', calls: [call('call_read', 'read', { path: '.env' })] },
      { text: 'Invented answer one.' },
    );
    await pi.run({ type: 'prompt', message: 'Invented prompt one.' });
    const first = await leaf();
    model.next({ calls: [call('call_cat', 'bash', { command: 'cat .env' })] }, { text: 'Invented answer two.' });
    await pi.run({ type: 'prompt', message: '/two' });
    model.next(
      {
        calls: [
          call('call_write', 'write', { path: 'notes.txt', content: 'Invented note line.\n' }),
          call('call_edit', 'edit', { path: '.env', edits: [{ oldText: 'SHOP', newText: 'SHOP' + '_A' }] }),
          call('call_grep', 'grep', { pattern: 'SHOP', path: '.env' }),
          call('call_find', 'find', { pattern: '*.txt' }),
          call('call_ls', 'ls', {}),
        ],
      },
      { text: 'Invented answer three.' },
    );
    await pi.run({ type: 'prompt', message: 'Invented picture prompt.', images: [{ type: 'image', data: PNG, mimeType: 'image/png' }] });
    await pi.send({ type: 'bash', command: 'cat .env' });
    model.next({ text: 'Invented skill answer.' });
    await pi.run({ type: 'prompt', message: '/skill:invented Invented skill argument.' });
    const old = await leaf();

    // A branch from the first answer, then a return to the old branch.
    await pi.send({ type: 'prompt', message: `/goto ${first}` });
    model.next({ text: 'Invented branch answer.' });
    await pi.run({ type: 'prompt', message: 'Invented branch prompt.' });
    await pi.send({ type: 'prompt', message: `/goto ${old}` });
    model.next({ text: 'Invented return answer.' });
    await pi.run({ type: 'prompt', message: 'Invented return prompt.' });

    await pi.send({ type: 'prompt', message: `/extra ${first}` });
    // A branch that ends with a summary of what it left, and the return.
    const kept = await leaf();
    await pi.send({ type: 'prompt', message: `/summed ${first}` });
    model.next({ text: 'Invented summed answer.' });
    await pi.run({ type: 'prompt', message: 'Invented summed prompt.' });
    await pi.send({ type: 'prompt', message: `/goto ${kept}` });

    await pi.send({ type: 'compact' });
    model.next({ text: 'Invented answer after the compaction.' });
    await pi.run({ type: 'prompt', message: 'Invented prompt after the compaction.' });
    main = String((await pi.send({ type: 'get_state' })).sessionFile);

    const [target] = (await pi.send({ type: 'get_fork_messages' })).messages as Raw[];
    const later = ((await pi.send({ type: 'get_fork_messages' })).messages as Raw[]).at(-1);
    await pi.send({ type: 'fork', entryId: String((later ?? target)?.entryId) });
    model.next({ text: 'Invented fork answer.' });
    await pi.run({ type: 'prompt', message: 'Invented fork prompt.' });
    forked = String((await pi.send({ type: 'get_state' })).sessionFile);
    exits.push((await pi.close()).status);

    // A resume, one headless run and one headless run with an attached file.
    model.next({ text: 'Invented resumed answer.' });
    const headless = async (...args: string[]) => {
      exits.push((await scratch.run(process.execPath, [program, '-p', ...flags, ...args], options)).status);
    };
    await headless('--session', main, 'Invented resumed prompt.');
    const before = new Set(filesBelow(sessions, '.jsonl'));
    model.next({ text: 'Invented attached answer.' });
    await headless('@.env', 'Invented attached prompt.');
    attached = filesBelow(sessions, '.jsonl').find(path => !before.has(path)) ?? '';
  }, 600_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    await new Promise(done => setTimeout(done, 300));
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  it('ends each run normally and takes each reply of the model server', () => {
    expect([exits, model.waiting()]).toEqual([[0, 0, 0], 0]);
  });

  it('writes one file for each session, in one folder for the project', () => {
    expect(filesBelow(sessions, '.jsonl')).toEqual([main, forked, attached].toSorted());
    expect(linesOf(main)[0]).toMatchObject({ type: 'session', version: 3, cwd: scratch.work });
    expect(relative(sessions, main)).toMatch(/^--.+--\/[^/]+\.jsonl$/u);
    expect(piSessionId(basename(main))).toBe(linesOf(main)[0]?.id);
  });

  it('writes these row types', () => {
    const rows = [main, forked, attached].flatMap(linesOf);
    expect([...new Set(rows.map(row => String(row.type)))].toSorted()).toEqual([
      'branch_summary', 'compaction', 'custom', 'custom_message', 'label', 'message', 'model_change', 'session',
      'session_info', 'thinking_level_change',
    ]);
    expect([...new Set(rows.filter(row => row.message !== undefined).map(row => String(row.message.role)))].toSorted())
      .toEqual(['assistant', 'bashExecution', 'system', 'toolResult', 'user']);
  });

  it('names the parent of a fork by the path of its file, and gives no header a mark of a headless run', () => {
    expect(linesOf(forked)[0]?.parentSession).toBe(main);
    expect(Object.keys(linesOf(attached)[0] ?? {}).toSorted()).toEqual(['cwd', 'id', 'timestamp', 'type', 'version']);
  });

  it('joins the two text parts of a prompt with a line break into one', () => {
    const contents = linesOf(main).filter(row => row.message?.role === 'user').map(row => row.message.content);
    expect(contents).toContainEqual([{ type: 'text', text: 'Invented first part.\nInvented second part.' }]);
  });

  it('gives the reader no unknown row, each invented text one time and no value of .env', async () => {
    const project = unwrap(checkActiveProject(initializedRoot()));
    unwrap(repairAtStart(project));
    try {
      const key = Buffer.from(unwrap(readState(project)).hmac_key, 'hex');
      const readInto = async (file: string) => {
        const source = unwrap(piSource({ file, key }));
        const made = unwrap(await ingestSession(project, source, { runner: linearRunner }));
        const paths = unwrap(pathsForHeader(unwrap(findHeader(project, made.sessionId))));
        const side = unwrap(readSideFile(project, paths));
        if (side.state !== 'known') throw new Error(`side file is ${side.state}`);
        return { session: source.session, side: side.side, events: storedEvents(project, made.sessionId) };
      };
      const [first, second, third] = [await readInto(main), await readInto(forked), await readInto(attached)];
      const count = (read: typeof first, text: string) => read.events.filter(event => event.text === text).length;
      const undone = first.events.filter(event => first.side.undone.some(([from, to]) => event.seq >= from && event.seq <= to));

      expect([first.side.unknown, second.side.unknown, third.side.unknown]).toEqual([[], [], []]);
      for (const text of [
        'Invented prompt one.', 'Invented answer one.', 'Invented first part.\nInvented second part.',
        'Invented picture prompt.', 'Invented skill answer.', 'Invented branch prompt.', 'Invented return prompt.',
        'Invented summed prompt.', 'Invented injected note.', 'Invented prompt after the compaction.',
        'Invented resumed prompt.',
      ]) expect(count(first, text), text).toBe(1);
      expect(undone.map(event => event.text)).toEqual(expect.arrayContaining(['Invented branch prompt.', 'Invented summed prompt.']));
      expect(undone.map(event => event.text)).not.toContain('Invented return prompt.');
      expect(first.events.filter(event => event.kind === 'summary').length).toBe(2);
      expect(second.session.copyOf).toEqual({ agent: 'pi', nativeId: first.session.nativeId });
      expect(count(second, 'Invented prompt one.')).toBe(0);
      expect(count(second, 'Invented fork prompt.')).toBe(1);
      expect(first.side.prompts.map(([, , mark]) => mark)).toContain('later');
      expect(count(third, `<file name="${join(scratch.work, '.env')}">${LISTED_FILE_DROP}</file>\nInvented attached prompt.`)).toBe(1);
      expect([first, second, third].flatMap(read => read.events).filter(event => event.text.includes(ENV_VALUE))).toEqual([]);
    } finally {
      rmSync(project.root, { recursive: true });
    }
  });
});
