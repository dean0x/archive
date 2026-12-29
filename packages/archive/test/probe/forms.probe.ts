import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel } from '../../../../tests/helpers/fake-model.js';

// An opt-in check of the row forms of OpenCode and Cline. It runs only with ARCHIVE_PROOF=1. Each program gets one
// invented session in a scratch folder and a model server on this machine. Each test states a fact that the run showed.
// It is a check of the form of the rows, not a reader.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const OPENCODE = '1.19.6';
const CLINE = '3.0.77';
const ENV_VALUE = 'invented-value-123';
const ENV_LINE = `SHOP_TOKEN=${ENV_VALUE}`;
/** The fake server reads no key. Each program only needs one to start a call. */
const MADE_KEY = randomUUID();

type Json = Record<string, any>;

const chunk = (type: string, data: Buffer): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, check]);
};
/** A valid 1 x 1 picture. */
const PNG = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  chunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0]))), chunk('IEND', Buffer.alloc(0)),
]);
const pause = (ms: number): Promise<unknown> => new Promise(done => setTimeout(done, ms));
const project = (scratch: Scratch): void => {
  writeFileSync(join(scratch.work, '.env'), `${ENV_LINE}\n`);
  writeFileSync(join(scratch.work, 'AGENTS.md'), 'Invented house rule: use tabs.\n');
};
/** Kills each program of the run and fails if one of them still runs. */
const end = async (scratch: Scratch | undefined, model: FakeModel | undefined): Promise<void> => {
  scratch?.close();
  await model?.close();
  await pause(300);
  expect(scratch?.leftPrograms() ?? []).toEqual([]);
};

describe.runIf(ACTIVE)(`the rows of OpenCode ${OPENCODE}`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  const events: Json[] = [];
  const snapshots: Record<string, Json[]> = {};
  let sessions: Json[] = [];
  let rows: Array<{ session: string; message: string; role: string; id: string; part: Json }> = [];
  let tables: Record<string, number> = {};

  const read = <T>(query: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(scratch.home, '.local', 'share', 'opencode', 'opencode.db'), { readOnly: true });
    try {
      return query(db);
    } finally {
      db.close();
    }
  };
  const parts = (): Json[] => read(db => db.prepare('select id, time_updated, data from part order by id').all() as Json[]);
  const look = (name: string) => async (): Promise<void> => {
    await pause(800);
    snapshots[name] = parts();
  };
  const sessionOf = (text: string): string => rows.find(row => String(row.part.text).includes(text))?.session ?? '';
  const tool = (callId: string) => rows.find(row => row.part.callID === callId);
  const inMessage = (text: string): Json[] => {
    const message = rows.find(row => row.part.text === text)?.message;
    return rows.filter(row => row.message === message).map(row => row.part);
  };
  /** The states of one tool part in the order of its changes, as the event stream of the server sent them. */
  const states = (callId: string): Json[] => events
    .filter(event => event.type === 'message.part.updated' && event.properties.part.callID === callId)
    .map(event => event.properties.part);

  beforeAll(async () => {
    scratch = createScratch('opencode');
    model = await startFakeModel();
    const installed = await scratch.install('opencode', 'opencode-darwin-arm64', OPENCODE);
    const binary = join(installed, 'bin', 'opencode');
    // Only the two invented commands can run. A command or a tool that is not here is refused.
    writeFileSync(join(scratch.folder('home', '.config', 'opencode'), 'opencode.json'), JSON.stringify({
      model: 'fake/invented-model', autoupdate: false, share: 'disabled',
      provider: {
        fake: {
          npm: '@ai-sdk/openai-compatible', name: 'fake', options: { baseURL: model.url, apiKey: MADE_KEY },
          models: {
            'invented-model': {
              name: 'Invented', tool_call: true, reasoning: true, attachment: true,
              modalities: { input: ['text', 'image'], output: ['text'] }, limit: { context: 100_000, output: 4_000 },
            },
          },
        },
      },
      permission: { edit: 'deny', webfetch: 'deny', read: 'allow', task: 'allow', bash: { '*': 'deny', 'cat .env': 'allow', ls: 'allow' } },
    }));
    project(scratch);
    const env = scratch.env({});
    const server = scratch.start(binary, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { env, cwd: scratch.work, timeoutMs: 150_000 });
    const url = await new Promise<string>((done, fail) => {
      let seen = '';
      const listen = (data: Buffer): void => {
        seen += data.toString();
        const found = /listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(seen);
        if (found?.[1] !== undefined) done(found[1]);
      };
      server.child.stdout?.on('data', listen);
      server.child.stderr?.on('data', listen);
      setTimeout(() => fail(new Error(`no address: ${seen.slice(-800)}`)), 60_000).unref();
    });
    const stop = new AbortController();
    void fetch(`${url}/event`, { signal: stop.signal }).then(async response => {
      let buffer = '';
      for await (const data of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += new TextDecoder().decode(data);
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) if (frame.startsWith('data:')) events.push(JSON.parse(frame.slice(5)) as Json);
      }
    }).catch(() => {});
    const call = async (path: string, body: Json): Promise<Json> => {
      const response = await fetch(`${url}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
      });
      const value = await response.text();
      if (!response.ok) throw new Error(`${path} ${response.status} ${value.slice(0, 600)}`);
      return JSON.parse(value) as Json;
    };
    const session = await call('/session', {});
    const say = (content: Json[]): Promise<Json> =>
      call(`/session/${session.id}/message`, { model: { providerID: 'fake', modelID: 'invented-model' }, parts: content });
    model.next(
      { reasoning: 'Invented thought.', calls: [{ id: 'call_read', name: 'read', args: JSON.stringify({ filePath: join(scratch.work, '.env') }) }] },
      { calls: [{ id: 'call_shell', name: 'bash', args: '{"command": "cat .env", "description": "Show the file"}' }], midway: look('midCall') },
      { text: 'Invented answer one.', midway: look('midAnswer') },
    );
    await say([{ type: 'text', text: 'Invented prompt one.' }]);
    await pause(1_000);
    snapshots.first = parts();
    model.next({ text: 'Invented answer two.' });
    await say([
      { type: 'text', text: 'Invented part A.' }, { type: 'text', text: 'Invented part B.' },
      { type: 'file', mime: 'image/png', filename: 'dot.png', url: `data:image/png;base64,${PNG.toString('base64')}` },
    ]);
    model.next(
      { calls: [{ id: 'call_task', name: 'task', args: JSON.stringify({ description: 'Invented subtask', prompt: 'Invented subtask prompt.', subagent_type: 'general' }) }] },
      { text: 'Invented subagent answer.' },
      { text: 'Invented answer three.' },
    );
    await say([{ type: 'text', text: 'Invented prompt three.' }]);
    await pause(1_500);
    stop.abort();
    server.kill();
    await server.exit;
    model.next({ calls: [{ id: 'call_ls', name: 'bash', args: '{"command":"ls","description":"List"}' }] }, { text: 'Invented headless answer.' });
    const headless = await scratch.run(binary, ['run', 'Invented headless prompt.'], { env, cwd: scratch.work, timeoutMs: 90_000 });
    if (headless.status !== 0 || model.waiting() !== 0) throw new Error(`run ${headless.status}: ${headless.stderr.slice(-800)}`);

    snapshots.last = parts();
    sessions = read(db => db.prepare('select * from session order by id').all() as Json[]);
    rows = read(db => db.prepare(
      'select m.session_id as session, m.id as message, m.data as info, p.id as id, p.data as data '
      + 'from message m join part p on p.message_id = m.id order by p.id',
    ).all() as Json[]).map(row => ({
      session: String(row.session), message: String(row.message), role: String(JSON.parse(String(row.info)).role),
      id: String(row.id), part: JSON.parse(String(row.data)) as Json,
    }));
    tables = read(db => Object.fromEntries(['message', 'part', 'session_message']
      .map(table => [table, Number((db.prepare(`select count(*) as n from ${table}`).get() as Json).n)])));
  }, 600_000);

  afterAll(() => end(scratch, model));

  it('keeps sessions, messages and parts in tables of one database, with the V2 message table empty', () => {
    expect(tables.message).toBeGreaterThan(0);
    expect(tables.part).toBeGreaterThan(0);
    expect(tables.session_message).toBe(0);
  });

  it('gives a session a native id, a folder, a start time, a version and a parent for a subagent', () => {
    expect(sessions).toHaveLength(3);
    for (const session of sessions) {
      expect(session.id).toMatch(/^ses_[0-9A-Za-z]{26}$/u);
      expect(session.directory).toBe(scratch.work);
      expect(session.time_created).toEqual(expect.any(Number));
      expect(session.version).toBe(OPENCODE);
    }
    const [main, child] = [sessionOf('Invented prompt one.'), sessionOf('Invented subtask prompt.')];
    expect(sessions.find(session => session.id === child)?.parent_id).toBe(main);
    expect(sessions.find(session => session.id === main)?.parent_id).toBeNull();
  });

  it('writes deny rules on the session of `opencode run`, and none on a session of the server', () => {
    const permission = (text: string): unknown => sessions.find(session => session.id === sessionOf(text))?.permission;
    expect(JSON.parse(String(permission('Invented headless prompt.'))).map((rule: Json) => [rule.permission, rule.action]))
      .toEqual([['question', 'deny'], ['plan_enter', 'deny'], ['plan_exit', 'deny']]);
    expect(permission('Invented prompt one.')).toBeNull();
  });

  it('gives each text of a prompt its own part with its own id', () => {
    const [first] = inMessage('Invented prompt one.');
    expect(first).toEqual({ type: 'text', text: 'Invented prompt one.' });
    expect(inMessage('Invented part A.').map(part => [part.type, part.text])).toEqual(
      [['text', 'Invented part A.'], ['text', 'Invented part B.'], ['file', undefined]]);
    expect(rows.every(row => /^prt_[0-9A-Za-z]{26}$/u.test(row.id) && /^msg_[0-9A-Za-z]{26}$/u.test(row.message))).toBe(true);
  });

  it('adds quotes to the text of a prompt that `opencode run` gets as one argument', () => {
    expect(rows.find(row => row.role === 'user' && row.session === sessionOf('Invented headless prompt.'))?.part.text)
      .toBe('"Invented headless prompt."');
  });

  it('holds the prompt of a subagent in a user row of the child session', () => {
    expect(rows.find(row => row.part.text === 'Invented subtask prompt.')?.role).toBe('user');
  });

  it('holds a tool call and its result in one part, with the call id of the model and an object as input', () => {
    expect(tool('call_shell')?.part).toMatchObject({
      type: 'tool', tool: 'bash', callID: 'call_shell',
      state: { status: 'completed', input: { command: 'cat .env', description: 'Show the file' }, output: `${ENV_LINE}\n` },
    });
    expect(tool('call_read')?.part).toMatchObject({ type: 'tool', tool: 'read', state: { input: { filePath: join(scratch.work, '.env') } } });
  });

  it('holds the value of `.env` in the output and in the metadata of the read and the shell part', () => {
    for (const id of ['call_read', 'call_shell']) {
      expect(tool(id)?.part.state.output).toContain(ENV_VALUE);
      expect(JSON.stringify(tool(id)?.part.state.metadata)).toContain(ENV_VALUE);
    }
  });

  it('holds reasoning as a part and a picture as a data address, and no injected text', () => {
    expect(rows.find(row => row.part.type === 'reasoning')?.part.text).toBe('Invented thought.');
    expect(rows.find(row => row.part.type === 'file')?.part.url).toBe(`data:image/png;base64,${PNG.toString('base64')}`);
    expect(JSON.stringify(rows)).not.toContain('Invented house rule');
  });

  it('changes the input of a tool part and the text of an answer part under the same id while the reply streams', () => {
    const seen = states('call_shell');
    expect(new Set(seen.map(part => part.id)).size).toBe(1);
    expect(seen[0]?.state).toMatchObject({ status: 'pending', input: {} });
    expect(seen.at(-1)?.state).toMatchObject({ status: 'completed', input: { command: 'cat .env' } });
    const stored = (name: string): Json[] => (snapshots[name] ?? []).map(row => JSON.parse(String(row.data)) as Json);
    expect(stored('midCall').find(part => part.callID === 'call_shell')?.state).toMatchObject({ status: 'pending', input: {} });
    // The answer that streams now is the last text part. It has no text and no end time yet.
    const streaming = stored('midAnswer').filter(part => part.type === 'text').at(-1);
    expect([streaming?.text, streaming?.time?.end]).toEqual(['', undefined]);
  });

  it('changes no part of the first turn in the later turns', () => {
    const later = new Map((snapshots.last ?? []).map(row => [row.id, row]));
    expect(snapshots.first?.length).toBeGreaterThan(0);
    for (const row of snapshots.first ?? []) expect(later.get(row.id)).toEqual(row);
  });
});

describe.runIf(ACTIVE)(`the rows of Cline ${CLINE}`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  const snapshots: Record<string, Record<string, Json>> = {};
  let screen = '';
  let interactive: { manifest: Json; messages: Json[] };
  let headless: { manifest: Json; messages: Json[] };

  const files = (): Record<string, Json> => {
    const sessions = join(scratch.home, '.cline', 'data', 'sessions');
    const out: Record<string, Json> = {};
    for (const name of readdirSync(sessions, { recursive: true, encoding: 'utf8' })) {
      if (name.endsWith('.json')) out[name] = JSON.parse(readFileSync(join(sessions, name), 'utf8')) as Json;
    }
    return out;
  };
  const look = (name: string) => async (): Promise<void> => {
    await pause(800);
    snapshots[name] = files();
  };
  const messagesOf = (name: string): Json[] =>
    Object.entries(snapshots[name] ?? {}).find(([file]) => file.endsWith('.messages.json'))?.[1].messages ?? [];
  const block = (messages: Json[], test: (content: Json) => boolean): Json | undefined =>
    messages.flatMap(message => message.content as Json[]).find(test);
  const result = (messages: Json[], callId: string): Json | undefined =>
    block(messages, content => content.type === 'tool_result' && content.tool_use_id === callId);

  beforeAll(async () => {
    scratch = createScratch('cline');
    model = await startFakeModel();
    const installed = await scratch.install('cline', '@cline/cli-darwin-arm64', CLINE);
    const binary = join(installed, 'bin', 'cline');
    const env = scratch.env({});
    project(scratch);
    const auth = await scratch.run(binary, ['auth', '-p', 'openai-compatible', '-k', MADE_KEY, '-b', model.url, '-m', 'invented-model'],
      { env, cwd: scratch.work, timeoutMs: 60_000 });
    if (auth.status !== 0) throw new Error(`auth ${auth.status}: ${auth.stderr.slice(-800)}`);

    // A relay between this process and a terminal. It answers the two questions of the program about the terminal.
    const relay = join(scratch.root, 'relay.exp');
    writeFileSync(relay, [
      'set stty_init "rows 50 columns 160"', 'set timeout 150', 'spawn -noecho {*}$argv', 'set pty $spawn_id', 'expect {',
      '  -i $pty -re {\\x1b\\[6n} { send -i $pty "\\x1b\\[1;1R"; exp_continue }',
      '  -i $pty -re {\\x1b\\[c} { send -i $pty "\\x1b\\[?62;22c"; exp_continue }',
      '  -i $pty -re {.+?(?=\\x1b)} { exp_continue }',
      '  -i $user_spawn_id -re {.+} { send -i $pty -- $expect_out(0,string); exp_continue }',
      '  -i $pty eof {}', '}', '',
    ].join('\n'));
    const tui = scratch.start('/usr/bin/expect', [relay, binary, '-i', '--auto-approve', 'false'],
      { env: { ...env, TERM: 'xterm-256color' }, cwd: scratch.work, timeoutMs: 120_000 });
    tui.child.stdout?.on('data', (data: Buffer) => { screen += data.toString(); });
    const plain = (from: number): string => screen.slice(from).replace(/\x1b\[[0-9;?<>=$ "]*[a-zA-Z~]/gu, ' ');
    const until = async (test: () => boolean, what: string): Promise<void> => {
      for (let tries = 0; tries < 300; tries += 1) {
        if (test()) return;
        await pause(100);
      }
      throw new Error(`no ${what}: ${plain(Math.max(0, screen.length - 3_000)).replace(/\s+/gu, ' ').slice(-700)}`);
    };
    const keys = async (value: string, ms = 1_500): Promise<void> => {
      tui.child.stdin?.write(value);
      await pause(ms);
    };
    const turn = async (prompt: string, approve?: string): Promise<void> => {
      const from = screen.length;
      await keys(prompt, 800);
      await keys('\r', 500);
      if (approve !== undefined) {
        await until(() => plain(from).includes('Approve tool call'), 'approval question');
        // The harness approves only the invented command of this turn.
        if (!plain(from).includes(approve)) throw new Error('the question is about another command');
        await pause(800);
        await keys('y', 500);
      }
      await until(() => model.waiting() === 0, 'last reply');
      await pause(2_500);
    };
    await until(() => plain(0).includes('Yes, I trust'), 'trust question');
    await pause(1_000);
    await keys('\r', 6_000);
    // An offer of a paid plan closes with any key.
    if (plain(0).includes('ClinePass')) await keys('x');
    model.next(
      { reasoning: 'Invented thought.', calls: [{ id: 'call_read', name: 'read_files', args: JSON.stringify({ files: [{ path: join(scratch.work, '.env') }] }) }] },
      { calls: [{ id: 'call_shell', name: 'run_commands', args: '{"commands": ["cat .env"]}' }], midway: look('midCall') },
      { text: 'Invented answer one.', midway: look('midAnswer') },
    );
    await turn('Invented prompt one.', 'cat .env');
    snapshots.first = files();
    model.next({ text: 'Invented answer two.' });
    await turn('Invented part A. @AGENTS.md Invented part B.');
    model.next({ calls: [{ id: 'call_ls', name: 'run_commands', args: '{"commands":["ls"]}' }] }, { text: 'Invented answer three.' });
    await turn('Invented prompt three.', 'ls');
    tui.kill();
    await tui.exit;
    model.next({ calls: [{ id: 'call_headless', name: 'run_commands', args: '{"commands":["ls"]}' }] }, { text: 'Invented headless answer.' });
    const run = await scratch.run(binary, ['--auto-approve', 'false', 'Invented headless prompt.'], { env, cwd: scratch.work, timeoutMs: 90_000 });
    if (run.status !== 0 || model.waiting() !== 0) throw new Error(`run ${run.status}: ${run.stderr.slice(-800)}`);
    await pause(1_500);
    snapshots.last = files();

    const session = (isInteractive: boolean): { manifest: Json; messages: Json[] } => {
      const all = Object.entries(snapshots.last ?? {});
      const [file, manifest] = all.find(([, value]) => value.interactive === isInteractive) ?? ['', {}];
      return { manifest, messages: all.find(([name]) => name === file.replace(/\.json$/u, '.messages.json'))?.[1].messages ?? [] };
    };
    interactive = session(true);
    headless = session(false);
  }, 600_000);

  afterAll(() => end(scratch, model));

  it('keeps a manifest and a message document for each session, in a folder with the session id', () => {
    const id = String(interactive.manifest.session_id);
    expect(id).toMatch(/^\d{13}_[0-9a-z]{5}$/u);
    expect(Object.keys(snapshots.last ?? {})).toEqual(expect.arrayContaining([`${id}/${id}.json`, `${id}/${id}.messages.json`]));
    expect(interactive.manifest).toMatchObject({ source: 'cli', cwd: scratch.work, workspace_root: scratch.work });
    expect(interactive.manifest.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(interactive.manifest.metadata.sessionHistoryOrigin).toEqual({ mode: 'user', version: CLINE });
  });

  it('says in the manifest if a session is interactive', () => {
    expect([interactive.manifest.interactive, headless.manifest.interactive]).toEqual([true, false]);
    expect(headless.manifest.metadata.sessionHistoryOrigin.mode).toBe('user');
  });

  it('wraps the typed text of a prompt, also in a headless session', () => {
    const wrapped = (text: string): Json => ({ type: 'text', text: `<user_input mode="act">${text}</user_input>` });
    expect(interactive.messages[0]?.content).toEqual([wrapped('Invented prompt one.')]);
    expect(headless.messages[0]?.content).toEqual([wrapped('Invented headless prompt.')]);
  });

  it('keeps one text for a typed prompt with a file mention, and adds the whole file as a second block', () => {
    const message = interactive.messages.find(entry => JSON.stringify(entry).includes('Invented part A.'));
    expect(message?.content).toEqual([
      { type: 'text', text: '<user_input mode="act">Invented part A. @AGENTS.md Invented part B.</user_input>' },
      { type: 'file', path: join(scratch.work, 'AGENTS.md'), content: 'Invented house rule: use tabs.\n' },
    ]);
  });

  it('holds reasoning, a tool call with an object as input, and its result in a message of role "user"', () => {
    expect(block(interactive.messages, content => content.type === 'thinking')?.thinking).toBe('Invented thought.');
    expect(block(interactive.messages, content => content.id === 'call_shell'))
      .toEqual({ type: 'tool_use', id: 'call_shell', name: 'run_commands', input: { commands: ['cat .env'] } });
    const holder = interactive.messages.find(message => (message.content as Json[]).some(content => content.tool_use_id === 'call_shell'));
    expect(holder?.role).toBe('user');
    expect(result(interactive.messages, 'call_shell')?.content).toEqual([{ query: 'cat .env', result: `${ENV_LINE}\n`, success: true }]);
  });

  it('holds the value of `.env` in the result of the read tool and of the shell tool', () => {
    expect(JSON.stringify(result(interactive.messages, 'call_read'))).toContain(ENV_VALUE);
    expect(JSON.stringify(result(interactive.messages, 'call_shell'))).toContain(ENV_VALUE);
  });

  it('refuses a tool that needs approval in a headless session, and holds that result as one string', () => {
    expect(result(headless.messages, 'call_headless')?.content).toEqual(expect.stringContaining('requires an interactive session'));
  });

  it('gives each message an id, and keeps the ids and the content through the later turns', () => {
    const first = messagesOf('first');
    expect(first).toHaveLength(6);
    expect(first.every(message => typeof message.id === 'string' && message.id !== '')).toBe(true);
    expect(interactive.messages.slice(0, first.length)).toEqual(first);
  });

  it('writes a message only when it is complete', () => {
    // Midway through the second reply and the third one, the document holds no part of that reply.
    expect([messagesOf('midCall').length, messagesOf('midAnswer').length]).toEqual([3, 5]);
  });

  it.todo('a subagent: `spawn_agent` started in one try, and the subagent sent no request to the model server');
});
