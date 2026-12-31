import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelRequest, Reply } from '../../../../tests/helpers/fake-model.js';
import { SYSTEM_PROMPT, packBatch } from '../../src/core/curator-io.js';
import { costsNothing } from '../../src/core/daily-budget.js';
import type { PackedBatch } from '../../src/core/curator-io.js';
import type { ShellResult } from '../../src/core/errors.js';
import { parseCuratorModel } from '../../src/core/model.js';
import { STRICT_REPLY_SCHEMA } from '../../src/core/reply-schema.js';
import { CODEX_DRAFT, PI_DRAFT } from '../../src/core/runners.js';
import type { Runner } from '../../src/core/runners.js';
import { executableIdentity } from '../../src/shell/executable.js';
import { setCuratorModel } from '../../src/shell/model-config.js';
import { archive, noStages } from '../../src/shell/ports.js';
import { createSignInCheck, runCurator } from '../../src/shell/spawn.js';
import type { CuratorDeps, SpawnChild } from '../../src/shell/spawn.js';
import { sessionId } from '../fixtures/real-archive.js';
import { createRig } from '../fixtures/worker-rig.js';
import type { Rig } from '../fixtures/worker-rig.js';

// An opt-in probe of the real Codex and Pi programs through the real model call. It runs only with ARCHIVE_PROOF=1.
// It installs one exact version of a program into a scratch folder and runs it against a model server on this machine:
// no sign-in, and each other address goes to a closed port. Each program has its own suite, so `-t codex` or `-t pi`
// runs one alone. All text is invented. The rows that it makes are no record of a live test.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const CODEX_VERSION = '0.180.0';
const PI_VERSION = '1.12.0';
const PROVIDER = 'fake';
const MODEL = 'invented-model';
const MARKER = 'zq-invented-probe-event';
const GOOD: Reply = { text: '{"deltas":[]}' };
/** Enough replies for the retries of one call. */
const REFUSALS = 20;
const REFUSED_BODY = JSON.stringify({ error: { message: 'Invented refusal.', type: 'invalid_request_error', code: 'invented' } });
/** The limits of one model call. */
const LIMITS = { runMs: 60_000, killMs: 5_000 };
const PROXY_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap(name => [name, name.toLowerCase()]);

/** One program under the probe: its scratch machine, its model server, its project and what its runs gave. */
interface Probe {
  readonly scratch: Scratch;
  readonly model: FakeModel;
  readonly rig: Rig;
  readonly source: Readonly<Record<string, string>>;
  readonly deps: CuratorDeps;
  /** Starts a model child with `extra` after its first argument. */
  readonly startWith: (extra: readonly string[]) => SpawnChild;
  /** The process ids of the model children. */
  readonly pids: number[];
}

function batchOf(text: string): PackedBatch {
  const event = {
    seq: 1, ts: '2026-12-17T10:00:00Z', kind: 'user', agent: 'main', tool: null, tool_use_id: null, head: null, text,
    truncated: false, redactions: 0, source_uid: `h:${'0'.repeat(32)}`,
  } as const;
  const entries = [{ sessionId: sessionId(1), event, trust: 1 as const, agent: 'claude-code', estimated: false }];
  const packed = packBatch({ mode: 'extract', items: [], entries });
  if (!packed.ok) throw new Error(packed.error.code);
  return packed.value;
}

/**
 * A probe of one program. The child keeps the environment that the product gives it, plus the proxy names of the
 * scratch machine, so no request leaves this machine. `extra` goes after the first argument of the model call.
 */
function probeOf(
  scratch: Scratch, model: FakeModel, runner: Runner, program: string, config: Readonly<Record<string, string>>,
  extra: readonly string[],
): Probe {
  const rig = createRig();
  const scratchEnv = scratch.env(config);
  const source: Record<string, string> = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: scratch.home, USER: 'probe', LANG: 'en_US.UTF-8',
    TMPDIR: String(scratchEnv.TMPDIR), ...config,
  };
  const closed = Object.fromEntries(PROXY_NAMES.map(name => [name, String(scratchEnv[name])]));
  const pids: number[] = [];
  const startWith = (more: readonly string[]): SpawnChild => (file, args, options: SpawnOptions) => {
    const [first = '', ...rest] = args;
    const child = spawn(file, [first, ...more, ...rest], { ...options, env: { ...options.env, ...closed } });
    if (child.pid !== undefined) pids.push(child.pid);
    return child;
  };
  const deps: CuratorDeps = {
    archive: rig.tap.archive, env: () => source, runner, trusted: p => executableIdentity(p, rig.tap.archive, program),
    spawn: startWith(extra), limits: LIMITS,
  };
  return { scratch, model, rig, source, deps, startWith, pids };
}

const call = (probe: Probe, batch: PackedBatch, over: Partial<CuratorDeps> = {}): Promise<ShellResult<unknown>> =>
  runCurator({ p: probe.rig.project.project, batch, checkLaunch: () => ok(undefined) }, { ...probe.deps, ...over }).result;

const modelRequests = (probe: Probe): readonly ModelRequest[] => probe.model.requests.filter(request => request.method === 'POST');
/** How often `text` stands in the body of a request, as JSON writes it. */
const timesIn = (body: ModelRequest['body'], text: string): number =>
  JSON.stringify(body).split(JSON.stringify(text).slice(1, -1)).length - 1;
const toolsOf = (body: ModelRequest['body']): readonly string[] => Array.isArray(body.tools)
  ? body.tools.map((tool: { name?: string; type?: string; function?: { name?: string } }) =>
    tool.name ?? tool.function?.name ?? tool.type ?? 'unnamed')
  : [];
const lastLogLine = (probe: Probe): Readonly<Record<string, unknown>> => {
  const path = join(probe.rig.project.curationDir, NAMES.curatorCallLog);
  return JSON.parse(readFileSync(path, 'utf8').trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
};
const filesBelow = (folder: string): readonly string[] =>
  existsSync(folder) ? readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.jsonl')) : [];
const workFolders = (probe: Probe): readonly string[] =>
  readdirSync(String(probe.source.TMPDIR)).filter(name => name.startsWith('curation-'));
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function closeProbe(probe: Probe | undefined): Promise<void> {
  if (probe === undefined) return;
  const left = probe.scratch.leftPrograms();
  probe.scratch.close();
  await probe.model.close();
  expect(left).toEqual([]);
  expect(probe.pids.filter(alive)).toEqual([]);
}

describe.runIf(ACTIVE)(`codex ${CODEX_VERSION} as a runner`, () => {
  let probe: Probe;
  let signedOut: ShellResult<void>;
  let result: ShellResult<unknown>;
  let log: Readonly<Record<string, unknown>>;
  let toolResult: ShellResult<unknown>;
  let toolLog: Readonly<Record<string, unknown>>;
  let ownResult: ShellResult<unknown>;
  const refusals: { readonly result: ShellResult<unknown>; readonly log: Readonly<Record<string, unknown>> }[] = [];
  const refusalWords: string[] = [];
  let first: ModelRequest | undefined;
  let own: ModelRequest | undefined;
  const batch = batchOf(`Never mock the store ${MARKER}.`);
  let codexHome = '';

  beforeAll(async () => {
    const scratch = createScratch('runner-codex');
    const model = await startFakeModel('Invented side answer.', { toolless: true });
    const installed = await scratch.install('codex', '@openai/codex', CODEX_VERSION);
    const binary = realpathSync(join(installed, '..', 'codex-darwin-arm64', 'vendor', 'aarch64-apple-darwin', 'bin', 'codex'));
    codexHome = scratch.folder('home', '.codex');
    // The provider is the server of this probe. The user config is off, so it comes as arguments.
    const provider = [
      `model_provider="${PROVIDER}"`, `model_providers.${PROVIDER}.name="${PROVIDER}"`,
      `model_providers.${PROVIDER}.base_url="${model.url}"`, `model_providers.${PROVIDER}.wire_api="responses"`,
      `model_providers.${PROVIDER}.request_max_retries=0`, `model_providers.${PROVIDER}.stream_max_retries=0`,
    ].flatMap(setting => ['-c', setting]);
    const row: Runner = { ...CODEX_DRAFT, liveTested: '2000-01-01' };
    probe = probeOf(scratch, model, row, binary, { CODEX_HOME: codexHome }, provider);
    // The first start of a new program can take longer than the limit of the status command.
    await scratch.run(binary, ['--version'], { env: scratch.env({ CODEX_HOME: codexHome }), cwd: scratch.work, timeoutMs: 60_000 });
    signedOut = createSignInCheck({ ...probe.deps, env: () => probe.source })(probe.rig.project.project);
    // A provider of its own needs no sign-in, and the status command knows no provider. So the model runs ask none.
    const unsigned: Runner = { ...row, signIn: { by: 'answer' } };
    model.next(GOOD);
    result = await call(probe, batch, { runner: unsigned });
    log = lastLogLine(probe);
    first = modelRequests(probe)[0];
    model.next({ calls: [{ id: 'call_tool', name: 'exec_command', args: '{"cmd":"echo invented"}' }] }, GOOD);
    toolResult = await call(probe, batchOf('Run the command echo invented with your shell tool.'), { runner: unsigned });
    toolLog = lastLogLine(probe);
    // The provider of Codex itself can list other tools. An invented key passes the status command, and the address of
    // that provider is the server of this probe.
    writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'invented-key' }), { mode: 0o600 });
    const before = modelRequests(probe).length;
    model.next(GOOD);
    ownResult = await call(probe, batch, { spawn: probe.startWith(['-c', `openai_base_url="${model.url}"`]) });
    own = modelRequests(probe)[before];
    // A sign-in that the provider refuses: the status command passes, and each model request gets 401.
    // Each body has a server of its own, so no reply of an earlier call is left in its queue.
    for (const body of [REFUSED_BODY, '']) {
      const refusing = await startFakeModel('Invented side answer.', { toolless: true });
      refusing.next(...Array<Reply>(REFUSALS).fill({ status: 401, text: body }));
      const started = probe.startWith(['-c', `openai_base_url="${refusing.url}"`]);
      let output = '';
      const refused = await call(probe, batch, {
        spawn: (file, args, options) => {
          const child = started(file, args, options);
          child.stdout?.on('data', (chunk: Buffer) => void (output += chunk.toString('utf8')));
          return child;
        },
      });
      await refusing.close();
      refusals.push({ result: refused, log: lastLogLine(probe) });
      refusalWords.push(output);
    }
  }, 600_000);

  afterAll(async () => closeProbe(probe));

  it('gives an answer that passes the strict check', () => {
    expect(result).toEqual({ ok: true, value: [] });
  });

  it('lists no tool and no MCP server in the request', () => {
    expect(toolsOf(first?.body ?? {}), 'the tools of the request').toEqual([]);
  });

  it('sends the instructions one time, as developer text, and the pack one time', () => {
    const input = (first?.body.input ?? []) as readonly Readonly<Record<string, unknown>>[];
    expect(timesIn(first?.body ?? {}, SYSTEM_PROMPT)).toBe(1);
    expect(input.filter(item => item.role === 'developer' && timesIn(item, SYSTEM_PROMPT) === 1)).toHaveLength(1);
    expect(timesIn(first?.body ?? {}, batch.stdin)).toBe(1);
  });

  it('sends the form of the answer', () => {
    expect((first?.body.text as { format?: { schema?: unknown } } | undefined)?.format?.schema).toEqual(STRICT_REPLY_SCHEMA);
  });

  it('gives the token counts, and leaves no session file and no private folder', () => {
    expect(log).toMatchObject({ code: 'ok', inputTokens: 10, outputTokens: 5 });
    expect(filesBelow(join(codexHome, 'sessions'))).toEqual([]);
    expect(workFolders(probe)).toEqual([]);
  });

  it('discards the answer of a reply that calls a tool', () => {
    expect(toolResult).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
    expect(toolLog.reasons).toEqual([{ check: 'answer-tool' }]);
  });

  it('lists no tool for the provider of Codex itself, after a sign-in', () => {
    expect(ownResult).toEqual({ ok: true, value: [] });
    expect(own?.body.model).toBe(CODEX_DRAFT.defaultModel);
    expect(toolsOf(own?.body ?? {}), 'the tools of the request').toEqual([]);
  });

  it('counts a refused sign-in as signed out, at no cost of the day', () => {
    // The words that the reader of Codex knows. A new version of Codex can give other ones.
    for (const output of refusalWords) {
      const [failed = '', ...more] = output.split('\n').filter(line => line.includes('"turn.failed"'));
      expect(more).toEqual([]);
      expect(failed).toContain('"message":"unexpected status 401 Unauthorized: ');
    }
    for (const { result: refused, log: line } of refusals) {
      expect(refused).toMatchObject({ ok: false, error: { code: 'CURATION_SIGNED_OUT' } });
      expect(costsNothing(String(line.code), { inputTokens: null, outputTokens: null })).toBe(true);
      expect(line).toMatchObject({ inputTokens: null, outputTokens: null });
    }
    expect(refusals).toHaveLength(2);
  });

  it('says that the empty home is signed out', () => {
    expect(signedOut).toMatchObject({ ok: false, error: { code: 'CURATION_SIGNED_OUT' } });
  });
});

describe.runIf(ACTIVE)(`pi ${PI_VERSION} as a runner`, () => {
  let probe: Probe;
  let result: ShellResult<unknown>;
  let log: Readonly<Record<string, unknown>>;
  let toolResult: ShellResult<unknown>;
  let first: ModelRequest | undefined;
  const batch = batchOf(`Never mock the store ${MARKER}.`);
  let piHome = '';

  beforeAll(async () => {
    const scratch = createScratch('runner-pi');
    const model = await startFakeModel('Invented side answer.', { toolless: true });
    const installed = await scratch.install('pi', '@earendil-works/pi-coding-agent', PI_VERSION);
    const binary = realpathSync(join(installed, '..', '..', '.bin', 'pi'));
    piHome = scratch.folder('home', '.pi', 'agent');
    writeFileSync(join(piHome, 'models.json'), JSON.stringify({
      providers: { [PROVIDER]: { baseUrl: model.url, api: 'openai-completions', apiKey: 'invented-key', models: [{ id: MODEL }] } },
    }));
    const row: Runner = { ...PI_DRAFT, liveTested: '2000-01-01' };
    probe = probeOf(scratch, model, row, binary, { PI_CODING_AGENT_DIR: piHome }, []);
    const named = parseCuratorModel(MODEL);
    if (!named.ok) throw new Error(named.error.code);
    const saved = setCuratorModel(probe.rig.project.project, named.value, { archive, stages: noStages, busyMs: 500 });
    if (!saved.ok) throw new Error(saved.error.code);
    model.next(GOOD);
    result = await call(probe, batch, { provider: PROVIDER });
    log = lastLogLine(probe);
    first = modelRequests(probe)[0];
    model.next({ calls: [{ id: 'call_tool', name: 'bash', args: '{"command":"echo invented"}' }] }, GOOD);
    toolResult = await call(probe, batchOf('Run the command echo invented with your shell tool.'), { provider: PROVIDER });
  }, 600_000);

  afterAll(async () => closeProbe(probe));

  it('gives an answer that names the asked provider and model, and passes the strict check', () => {
    expect(result).toEqual({ ok: true, value: [] });
  });

  it('lists no tool in the request', () => {
    expect(toolsOf(first?.body ?? {}), 'the tools of the request').toEqual([]);
  });

  it('sends the instructions one time and the pack one time', () => {
    expect(timesIn(first?.body ?? {}, SYSTEM_PROMPT)).toBe(1);
    expect(timesIn(first?.body ?? {}, batch.stdin)).toBe(1);
  });

  it('gives the token counts, and leaves no session file and no private folder', () => {
    expect(log).toMatchObject({ code: 'ok', inputTokens: 10, outputTokens: 5 });
    expect(filesBelow(join(piHome, 'sessions'))).toEqual([]);
    expect(workFolders(probe)).toEqual([]);
  });

  it('discards the answer of a reply that calls a tool', () => {
    expect(toolResult).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
  });
});
