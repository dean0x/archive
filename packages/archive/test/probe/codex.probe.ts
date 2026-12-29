import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertScratchPath, createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Exit, Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel } from '../../../../tests/helpers/fake-model.js';

// An opt-in probe of the real Codex program. It runs only with ARCHIVE_PROOF=1. It installs one exact version into a
// scratch folder, runs `codex exec` once against a model server on this machine, and reads the session file. Each test
// states a fact that this run showed. All text is invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const VERSION = '0.180.0';
const PROMPT = 'Invented prompt one.';
const ENV_VALUE = 'invented-value-123';
const ARGUMENTS = '{"cmd": "cat .env"}';

type Row = { readonly type: string; readonly ordinal?: number; readonly payload: Readonly<Record<string, any>> };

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

  it('holds a tool result in two rows: the output text for the model and a command item with the same id', () => {
    const [output] = of('response_item', 'function_call_output');
    expect(output?.call_id).toBe('call_env');
    expect(output?.output).toMatch(new RegExp(`^Chunk ID: [\\s\\S]*Output:\\nSHOP_TOKEN=${ENV_VALUE}\\n$`, 'u'));
    expect(items('CommandExecution').map(item => [item.id, item.aggregated_output])).toEqual([['call_env', `SHOP_TOKEN=${ENV_VALUE}\n`]]);
  });

  it('keeps reasoning as an item and as a response row', () => {
    expect(items('Reasoning').map(item => item.summary_text)).toEqual([['Invented thought.']]);
    expect(of('response_item', 'reasoning')).toHaveLength(1);
  });

  it.todo('both history modes, and equal text after `codex migrate-rollouts`');
  it.todo('two text parts, a picture, apply_patch, a subagent, resume, compact, revert and `.zst`');
  it.todo('the marks of an interactive session');
});
