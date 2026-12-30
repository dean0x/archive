import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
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
