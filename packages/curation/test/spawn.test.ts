import { EventEmitter } from 'node:events';
import fs, {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { ArchiveEvent, SessionId } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYSTEM_PROMPT, packBatch } from '../src/core/curator-io.js';
import type { PackedBatch } from '../src/core/curator-io.js';
import { readEnvelope } from '../src/core/envelope.js';
import { refusalsIn } from '../src/core/errors.js';
import type { ShellResult } from '../src/core/errors.js';
import {
  INSTALL_RECORD_NAME, MIN_CLAUDE_VERSION, answerFormOf, encodeInstallRecord, parseInstallRecord, versionAtLeast,
} from '../src/core/install.js';
import { parseCuratorModel } from '../src/core/model.js';
import { REPLY_SCHEMA } from '../src/core/reply-schema.js';
import { CLAUDE_CODE, CODEX_DRAFT, PI_DRAFT, RUNNERS, runnerOf } from '../src/core/runners.js';
import type { Runner } from '../src/core/runners.js';
import { parseDelta } from '../src/core/schema.js';
import { RELEASE_WAIT_MS } from '../src/shell/children.js';
import { logCurationError } from '../src/shell/errlog.js';
import * as executable from '../src/shell/executable.js';
import { git } from '../src/shell/git.js';
import { install } from '../src/shell/install.js';
import type { EnvMap, InstallDeps } from '../src/shell/install.js';
import { setCuratorModel } from '../src/shell/model-config.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord } from '../src/core/runner-record.js';
import { archive, noStages } from '../src/shell/ports.js';
import {
  CURATOR_ARGV, createSignInCheck, createVersionRunner, defaultCuratorLimits, programEnv, runCurator, stopWindowsTree, watch,
} from '../src/shell/spawn.js';
import type { ChildLike, CuratorDeps, CuratorRun, VersionRunner } from '../src/shell/spawn.js';
import { PURGE_POLL_MS } from '../src/shell/worker.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { builtBin } from '../../../tests/helpers/built-bin.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { stoppedClock } from './fixtures/busy.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

useHomeTrap();

const codeOf = (result: { readonly ok: boolean; readonly error?: { readonly code: string } }): string =>
  result.ok ? 'ok' : (result.error?.code ?? 'none');

const envelope = (fields: Record<string, unknown>): string =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, ...fields });

describe('the CLI envelope', () => {
  it('returns the model text of a successful envelope and ignores the other fields', () => {
    expect(readEnvelope(envelope({ result: '{"deltas":[]}', usage: { input_tokens: 3 } }), 0).result)
      .toEqual({ ok: true, value: '{"deltas":[]}' });
  });

  it.each([
    ['no cache fields', { input_tokens: 3 }, 3],
    ['cache creation only', { input_tokens: 3, cache_creation_input_tokens: 4 }, 7],
    ['cache reads only', { input_tokens: 3, cache_read_input_tokens: 5 }, 8],
    ['no uncached input count', { cache_read_input_tokens: 5 }, null],
    ['invalid uncached input count', { input_tokens: -1, cache_read_input_tokens: 5 }, null],
    ['invalid cache creation count', { input_tokens: 3, cache_creation_input_tokens: null }, null],
    ['invalid cache read count', { input_tokens: 3, cache_read_input_tokens: '5' }, null],
    ['a total at the limit', { input_tokens: 1, cache_read_input_tokens: 0x7ffffffe }, 0x7fffffff],
    ['a total above the limit', { input_tokens: 1, cache_read_input_tokens: 0x7fffffff }, null],
  ])('reports the input total for %s', (_title, usage, inputTokens) => {
    const stdout = envelope({ result: '{"deltas":[]}', usage: { ...usage, output_tokens: 2 } });
    expect(readEnvelope(stdout, 0).usage).toEqual({ inputTokens, outputTokens: 2 });
  });

  it('does not read a success text as a failure, whatever words it holds', () => {
    const text = 'Invalid API key. Usage limit reached. Please run /login.';

    expect(readEnvelope(envelope({ result: text }), 0).result).toEqual({ ok: true, value: text });
  });

  it.each([
    ['text that is not JSON', 'plain words', 0, 'CURATION_SCHEMA'],
    ['a JSON array', '[]', 0, 'CURATION_SCHEMA'],
    ['a JSON string', '"text"', 0, 'CURATION_SCHEMA'],
    ['an envelope with no result', envelope({}), 0, 'CURATION_SCHEMA'],
    ['an envelope whose result is not text', envelope({ result: 7 }), 0, 'CURATION_SCHEMA'],
    ['an empty stdout', '', 0, 'CURATION_SCHEMA'],
  ])('refuses %s as invalid output and names the check', (_title, stdout, exit, code) => {
    expect(readEnvelope(stdout, exit).result)
      .toMatchObject({ ok: false, error: { code, refusals: { leftOut: 0, reasons: [{ check: 'answer-envelope' }] } } });
  });

  it.each([
    ['an error flag with sign-out text', envelope({ is_error: true, result: 'Invalid API key - Please run /login' }), 1, 'CURATION_SIGNED_OUT'],
    ['an expired token', envelope({ is_error: true, subtype: 'error_during_execution', result: 'OAuth token has expired' }), 1, 'CURATION_SIGNED_OUT'],
    ['sign-out text with no envelope', 'Not logged in. Please run /login', 1, 'CURATION_SIGNED_OUT'],
    ['an error flag with usage-limit text', envelope({ is_error: true, result: 'Claude usage limit reached' }), 1, 'CURATION_USAGE_LIMIT'],
    ['a limit text with no envelope', "You've hit your limit", 1, 'CURATION_USAGE_LIMIT'],
    ['the max-turns subtype', envelope({ is_error: true, subtype: 'error_max_turns' }), 1, 'CURATION_MAX_TURNS'],
    ['the max-turns subtype with exit zero', envelope({ subtype: 'error_max_turns' }), 0, 'CURATION_MAX_TURNS'],
    ['a refusal stop reason', envelope({ stop_reason: 'refusal', result: '' }), 0, 'CURATION_REFUSED'],
    ['an error flag with other text', envelope({ is_error: true, result: 'Something else broke' }), 1, 'IO_ERROR'],
    ['an error subtype with no flag', envelope({ subtype: 'error_during_execution', result: 'x' }), 0, 'IO_ERROR'],
    ['an error flag with exit zero', envelope({ is_error: true, result: 'Something else broke' }), 0, 'IO_ERROR'],
    ['a success envelope with a failing exit', envelope({ result: '{"deltas":[]}' }), 1, 'IO_ERROR'],
    ['a success envelope with no exit code', envelope({ result: '{"deltas":[]}' }), null, 'IO_ERROR'],
    ['unknown text with a failing exit', 'unknown words', 2, 'IO_ERROR'],
  ])('maps %s to one safe code', (_title, stdout, exit, code) => {
    expect(codeOf(readEnvelope(stdout, exit).result)).toBe(code);
  });

  it('reads the text result even if an envelope has an extra object', () => {
    expect(readEnvelope(envelope({ structured_output: { deltas: [] }, result: 'the text' }), 0).result)
      .toEqual({ ok: true, value: 'the text' });
  });

  it('rejects an envelope with no text result', () => {
    expect(codeOf(readEnvelope(envelope({ structured_output: { deltas: [] } }), 0).result)).toBe('CURATION_SCHEMA');
  });

  it.each([
    ['a refusal stop reason', { stop_reason: 'refusal' }, 0, 'CURATION_REFUSED'],
    ['the max-turns subtype', { subtype: 'error_max_turns' }, 0, 'CURATION_MAX_TURNS'],
    ['an error flag', { is_error: true }, 0, 'IO_ERROR'],
    ['an error subtype', { subtype: 'error_during_execution' }, 0, 'IO_ERROR'],
    ['a failing exit', {}, 1, 'IO_ERROR'],
    ['no exit code', {}, null, 'IO_ERROR'],
  ])('never uses the text of an envelope with %s', (_title, over, exit, code) => {
    expect(codeOf(readEnvelope(envelope({ ...over, result: '{"deltas":[]}' }), exit).result)).toBe(code);
  });

  it('never carries the stdout text in the error it returns', () => {
    const marker = 'zq-synthetic-marker';
    const failures = [
      readEnvelope(envelope({ is_error: true, result: `Invalid API key ${marker}` }), 1).result,
      readEnvelope(`not json ${marker}`, 0).result,
      readEnvelope(`other ${marker}`, 1).result,
    ];

    for (const failure of failures) expect(JSON.stringify(failure)).not.toContain(marker);
  });
});

describe('the version floor', () => {
  it('names the lowest version on which the whole argument list was measured', () => {
    expect(MIN_CLAUDE_VERSION).toBe('2.1.286');
  });

  it.each([
    ['2.1.286', true],
    ['2.1.287', true],
    ['2.2.0', true],
    ['3.0', true],
    ['10.0.0', true],
    ['2.1.285', false],
    ['2.1', false],
    ['1.99.999', false],
    ['2.0.1000', false],
  ])('compares %s with the floor as %s', (version, expected) => {
    expect(versionAtLeast(version, MIN_CLAUDE_VERSION)).toBe(expected);
  });

  it('refuses a text that is not a version number', () => {
    expect(versionAtLeast('abc', MIN_CLAUDE_VERSION)).toBe(false);
    expect(versionAtLeast('', MIN_CLAUDE_VERSION)).toBe(false);
  });
});

describe('the answer form of a version', () => {
  it.each(['2.1.286', '2.1.353', '2.1.354', '2.1.358', '2.2.0'])('uses a text answer in %s', version => {
    expect(answerFormOf(version)).toBe('text');
  });
});

// ---- the model child, with the fake `claude` ----

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const T0 = 1_700_000_000_000;
const SESSION: SessionId = unwrap(parseSessionId('00000000-0000-4000-8000-000000000001'));
const CITE = `${SESSION}#1`;
const NODE_DIR = dirname(process.execPath);
/** Long enough for the node start of the fake, short enough that a hung child fails the test at once. */
const NORMAL = { runMs: 12_000, killMs: 4_000 };

interface Dump {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly umask: number;
  readonly pid: number;
  readonly stdin: string;
  readonly cwdEntries: readonly string[];
  readonly cwdMode: number;
}

interface Rig {
  readonly project: TestProject;
  /** The folder of the fake `claude` and its files. */
  readonly dir: string;
  readonly path: string;
  /** The temp root of the working folders: private, outside the project. */
  readonly tmp: string;
}

function privateFolder(prefix: string): string {
  return realpathSync(mkdtempSync(join(homedir(), prefix)));
}

function installDeps(pathValue: string): InstallDeps {
  return {
    archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock, nameSuffix: () => 'testsuffix',
    env: () => ({ PATH: pathValue }), cwd: () => homedir(),
  };
}

/** A fake `claude` in its own folder, with the mode that the fixture reads. */
function fakeClaude(config: Readonly<Record<string, unknown>>): { readonly dir: string; readonly path: string } {
  const dir = privateFolder('tools-');
  const path = join(dir, 'claude');
  copyFileSync(FIXTURE, path);
  chmodSync(path, 0o755);
  writeFileSync(join(dir, 'mode.json'), JSON.stringify(config));
  return { dir, path };
}

/** A project with the fake `claude` installed through the real install, so the record is the real one. */
function rig(config: Readonly<Record<string, unknown>>, options: { readonly installed?: boolean } = {}): Rig {
  const project = createTestProject();
  const claude = fakeClaude(config);
  if (options.installed !== false) {
    const done = install(project.project, installDeps(claude.dir));
    if (!done.ok) throw new Error(done.error.code);
  }
  return { project, ...claude, tmp: privateFolder('tmp-') };
}

function sourceEnv(tmp: string, extra: Readonly<Record<string, string>> = {}): EnvMap {
  return { PATH: `${NODE_DIR}:/usr/bin:/bin`, HOME: homedir(), USER: 'tester', LANG: 'C.UTF-8', TMPDIR: tmp, ...extra };
}

function event(seq: number, text: string): ArchiveEvent {
  return {
    seq, ts: '2026-12-17T10:00:00Z', kind: 'user', agent: 'main', tool: null, tool_use_id: null, head: null, text,
    truncated: false, redactions: 0, source_uid: `h:${'0'.repeat(32)}`,
  };
}

function batchOf(text = 'Never mock the store.'): PackedBatch {
  const entries = [{ sessionId: SESSION, event: event(1, text), trust: 1 as const, agent: 'claude-code', estimated: false }];
  const packed = packBatch({ mode: 'extract', items: [], entries });
  if (!packed.ok) throw new Error(packed.error.code);
  return packed.value;
}

function begin(r: Rig, over: Partial<CuratorDeps> = {}, batch: PackedBatch = batchOf()): CuratorRun {
  return runCurator({ p: r.project.project, batch, checkLaunch: () => ok(undefined) }, { archive, env: () => sourceEnv(r.tmp), limits: NORMAL, ...over });
}

const finish = (r: Rig, over: Partial<CuratorDeps> = {}, batch?: PackedBatch): Promise<ShellResult<unknown>> =>
  begin(r, over, batch).result;

function readJson<T>(dir: string, name: string): T | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, name), 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** macOS adds this variable to every process that it starts. The code under test does not pass it. */
const OS_ADDED = '__CF_USER_TEXT_ENCODING';

function withoutOsVariables(dump: Dump | undefined): Dump | undefined {
  if (dump === undefined) return undefined;
  const { [OS_ADDED]: _added, ...env } = dump.env;
  return { ...dump, env };
}

const dumpOf = (r: Rig): Dump | undefined => withoutOsVariables(readJson<Dump>(r.dir, 'dump.json'));
const ran = (r: Rig, name: 'dump.json' | 'probe.json'): boolean => existsSync(join(r.dir, name));

function seen(r: Rig): Dump {
  const dump = dumpOf(r);
  if (dump === undefined) throw new Error('The fake child did not start');
  return dump;
}

async function untilStarted(r: Rig): Promise<Dump> {
  for (let round = 0; round < 500; round += 1) {
    const dump = dumpOf(r);
    if (dump !== undefined) return dump;
    await new Promise<void>(resolve => setTimeout(resolve, 20));
  }
  throw new Error('The fake child never started');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const after = (argv: readonly string[], flag: string): string | undefined => argv[argv.indexOf(flag) + 1];

function writeRecord(r: Rig, bytes: Uint8Array): void {
  unwrap(archive.writeAnchorSibling(r.project.project, INSTALL_RECORD_NAME, bytes));
}

function recordOf(r: Rig): { readonly path: string; readonly dev: string; readonly ino: string } {
  return unwrap(parseInstallRecord(unwrap(archive.readAnchorSibling(r.project.project, INSTALL_RECORD_NAME))));
}

describe('a valid reply', () => {
  it('AC-6 returns the deltas of a reply that binds to the sent batch', async () => {
    const reply = JSON.stringify({ deltas: [{
      kind: 'add', citations: [CITE],
      fields: { type: 'lesson', title: 'Use real stores', line: 'Use a real store in tests.', body: 'A mock hides faults.', why: 'A mock store passed while the real store failed.' },
    }] });
    const r = rig({ mode: 'valid', reply });

    const result = await finish(r);

    expect(result).toMatchObject({ ok: true, value: [{ kind: 'add', fields: { title: 'Use real stores' }, citations: [{ sessionId: SESSION, seq: 1 }] }] });
  });

  it('AC-3 refuses a reply that cites an event that was never sent', async () => {
    const reply = JSON.stringify({ deltas: [{ kind: 'reinforce', itemId: 'use-real-abc123def456', citations: [`${SESSION}#9`] }] });
    const r = rig({ mode: 'valid', reply });

    expect(codeOf(await finish(r))).toBe('CURATION_EVIDENCE');
  });

  it('AC-6 returns an empty delta set for an empty reply', async () => {
    expect(await finish(rig({ mode: 'valid' }))).toEqual({ ok: true, value: [] });
  });
});

describe('text answers in old and new Claude Code versions', () => {
  const note = {
    kind: 'add', citations: [CITE],
    fields: { type: 'lesson', title: 'Use real stores', line: 'Use a real store in tests.', body: 'A mock hides faults.', why: 'A mock passed.' },
  };
  const bad = { kind: 'retire', itemId: 'never-sent-abc123def456', citations: [CITE], reason: 'It is no longer true.' };
  const VERSIONS = ['2.1.353 (Claude Code)', '2.1.354 (Claude Code)'] as const;

  it.each(VERSIONS)('keeps the good note of a text answer in %s', async version => {
    const r = rig({ mode: 'valid', version, reply: JSON.stringify({ deltas: [bad, note] }) });

    expect(await finish(r)).toMatchObject({ ok: true, value: [{ kind: 'add', fields: { title: 'Use real stores' } }] });
  });

  it('refuses an object of a wrong shape with the check of the strict parser', async () => {
    const r = rig({ mode: 'valid', version: VERSIONS[1], reply: '{"notes":[]}' });

    expect(await finish(r)).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA', refusals: { reasons: [{ check: 'answer-shape' }] } } });
  });
});

describe('the child arguments and input', () => {
  it('passes the saved model as one argument after a repeat init', async () => {
    const r = rig({ mode: 'valid' });
    const cwd = r.project.project.root;
    // Use the Git of the test run. The Apple launcher in /usr/bin can start slowly with a new TMPDIR.
    const env = { ...process.env, ...sourceEnv(r.tmp, { PATH: `${r.dir}:${NODE_DIR}:${process.env.PATH}` }) };
    const init = (...args: string[]) => spawnWithStdin(process.execPath, [builtBin, 'init', ...args], { input: '', cwd, env });
    expect(init('--curator-model', 'claude-sonnet-4-6')).toMatchObject({ kind: 'clean', stderr: '' });
    expect(init()).toMatchObject({ kind: 'clean', stderr: '' });
    expect(await finish(r)).toMatchObject({ ok: true });
    expect(after(seen(r).argv, '--model')).toBe('claude-sonnet-4-6');
  }, 40_000);

  it.each(['--other', 'name with space', 'x\n', 'x/y', 'x'.repeat(129)])('refuses a malformed model name: %j', model => {
    const r = rig({}, { installed: false });
    const run = spawnWithStdin(process.execPath, [builtBin, 'init', '--curator-model', model], {
      input: '', cwd: r.project.project.root,
    });
    expect(run).toMatchObject({ kind: 'failed', stderr: expect.stringMatching(/^BAD_INPUT: /u) });
  });

  it('does not start the model when consent ends during the version probe', async () => {
    const r = rig({ mode: 'valid' });
    const probe = createVersionRunner({ archive, env: () => sourceEnv(r.tmp) });
    let allowed = true;
    const request = { p: r.project.project, batch: batchOf(), checkLaunch: () => allowed ? ok(undefined) : err('NOT_ACTIVE') };
    const run = runCurator(request, { archive, env: () => sourceEnv(r.tmp), limits: NORMAL, version: p => {
      const result = probe(p);
      allowed = false;
      return result;
    } });
    expect(await run.result).toEqual(err('NOT_ACTIVE'));
    expect(ran(r, 'probe.json')).toBe(true);
    expect(ran(r, 'dump.json')).toBe(false);
  });

  // TP-49
  it('TP-49 starts the child with no tool, a strict empty MCP config, one turn, no hook, user settings only and no stored session', async () => {
    const r = rig({ mode: 'valid' });

    await finish(r);

    const { argv } = seen(r);
    expect(argv).toEqual(CURATOR_ARGV);
    expect(argv[0]).toBe('-p');
    expect(argv).not.toContain('--bare');
    expect(after(argv, '--tools')).toBe('');
    expect(argv).toContain('--strict-mcp-config');
    expect(after(argv, '--mcp-config')).toBe('{"mcpServers":{}}');
    expect(after(argv, '--max-turns')).toBe('1');
    expect(JSON.parse(after(argv, '--settings') ?? '')).toEqual({ disableAllHooks: true });
    expect(after(argv, '--setting-sources')).toBe('user');
    expect(argv).toContain('--safe-mode');
    expect(after(argv, '--permission-mode')).toBe('dontAsk');
    expect(argv.indexOf('--permission-prompts')).toBe(argv.indexOf('--permission-mode') + 2);
    expect(after(argv, '--permission-prompts')).toBe('none');
    expect(argv).toContain('--disable-slash-commands');
    expect(argv).toContain('--no-session-persistence');
    expect(after(argv, '--output-format')).toBe('json');
  });

  it('uses the one-turn arguments in version 2.1.353', async () => {
    const r = rig({ mode: 'valid', version: '2.1.353 (Claude Code)' });

    await finish(r);

    expect(seen(r).argv).toEqual(CURATOR_ARGV);
  });

  it.each(['2.1.354', '2.1.358', '2.2.0'])('uses the one-turn text arguments in %s', async version => {
    const r = rig({ mode: 'valid', version: `${version} (Claude Code)` });

    await finish(r);

    const { argv } = seen(r);
    expect(argv).toEqual(CURATOR_ARGV);
    expect(after(argv, '--max-turns')).toBe('1');
    expect(argv).not.toContain('--json-schema');
  });

  // TP-49
  it('TP-49 starts the file of the record by argv with no shell, in the working folder, with a piped stdin and no stderr', async () => {
    const r = rig({ mode: 'valid' });
    const calls: { file: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
    const { child } = stuckChild();

    await finish(r, { limits: { runMs: 30, killMs: 30 }, spawn: (file, args, options) => {
      calls.push({ file, args, options: { ...options } });
      return child;
    } });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ file: r.path, args: CURATOR_ARGV, options: { shell: false, stdio: ['pipe', 'pipe', 'ignore'] } });
    expect(dirname(String(calls[0]?.options.cwd))).toBe(r.tmp);
  });

  // TP-58
  it('TP-58 sends the fixed instructions as the system prompt and the events as JSON on stdin only', async () => {
    const marker = 'zq-synthetic-event-text';
    const r = rig({ mode: 'valid' });
    const batch = batchOf(`Never mock the store ${marker}.`);

    await finish(r, {}, batch);

    const dump = seen(r);
    expect(after(dump.argv, '--system-prompt')).toBe(SYSTEM_PROMPT);
    expect(SYSTEM_PROMPT).not.toContain(marker);
    expect(dump.stdin).toBe(batch.stdin);
    expect(JSON.parse(dump.stdin)).toMatchObject({ mode: 'extract', events: [{ cite: CITE, kind: 'user', text: expect.stringContaining(marker) }] });
    expect(dump.argv.join('\n')).not.toContain(marker);
    expect(Object.values(dump.env).join('\n')).not.toContain(marker);
  });

  it('AC-15 refuses an input over the 40,000 character cap before any start', async () => {
    const r = rig({ mode: 'valid' });

    const result = await finish(r, {}, { ...batchOf(), stdin: 'x'.repeat(40_001) });

    expect(codeOf(result)).toBe('CURATION_LIMIT');
    expect(ran(r, 'probe.json') || ran(r, 'dump.json')).toBe(false);
  });
});

describe('the child environment', () => {
  it.each([
    {
      system: 'windows',
      path: 'C:\\Tools',
      source: { PATH: 'C:\\Tools', SYSTEMROOT: 'C:\\Windows', home: 'C:\\Other', HOME: 'C:\\Home',
        tEmP: 'C:\\Temp', claude_config_dir: 'C:\\Config' },
      expected: { SystemRoot: 'C:\\Windows', HOME: 'C:\\Home', TEMP: 'C:\\Temp', TMP: 'C:\\Temp', CLAUDE_CONFIG_DIR: 'C:\\Config' },
    },
    { system: 'posix', path: '/tools', source: { PATH: '/tools', home: '/home/user' }, expected: {} },
  ] as const)('uses the variable names for $system', ({ system, path, source, expected }) => {
    const search = vi.spyOn(executable, 'safeSearchPath').mockReturnValue(ok(path));
    const folder = vi.spyOn(executable, 'safeConfigDirectory').mockImplementation((_p, _archive, value) => value);
    try {
      const env = programEnv({ root: '/project' }, { projectFolders: () => ok([]) }, { ...source }, 'CLAUDE_CONFIG_DIR', system);
      expect(env).toEqual(ok({ PATH: path, [NAMES.internalEnv]: '1', ...expected }));
    } finally {
      folder.mockRestore();
      search.mockRestore();
    }
  });

  // TP-48
  it('TP-48 gives the child only the allow list, the recursion guard and the two context switches', async () => {
    const r = rig({ mode: 'valid' });
    const config = privateFolder('config-');
    const source = sourceEnv(r.tmp, {
      ANTHROPIC_API_KEY: 'synthetic-key', ANTHROPIC_AUTH_TOKEN: 'synthetic-token', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_USE_BEDROCK: '1', HTTPS_PROXY: 'http://127.0.0.1:2',
      CLAUDE_PROJECT_DIR: r.project.root, [NAMES.projectRootEnv]: r.project.root, SECRET_TOKEN: 'synthetic-secret',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '0', [NAMES.internalEnv]: '0',
    });

    await finish(r, { env: () => source });

    expect(seen(r).env).toEqual({
      PATH: source.PATH, HOME: source.HOME, USER: 'tester', LANG: 'C.UTF-8', TMPDIR: r.tmp, CLAUDE_CONFIG_DIR: config,
      [NAMES.internalEnv]: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    });
  });

  // TP-48
  it('TP-48 drops an allowed variable that is empty or holds a NUL byte', async () => {
    const r = rig({ mode: 'valid' });

    await finish(r, { env: () => sourceEnv(r.tmp, { USER: '', LANG: 'C\0x' }) });

    expect(Object.keys(seen(r).env)).not.toContain('USER');
    expect(Object.keys(seen(r).env)).not.toContain('LANG');
  });

  // TP-48 TP-136
  it('TP-48 TP-136 probes the version by argv in the folder of the file with the base environment and the guard', () => {
    const r = rig({ mode: 'valid', version: '2.1.7 (Claude Code)' });
    const config = privateFolder('config-');
    const env = sourceEnv(r.tmp, { SECRET_TOKEN: 'synthetic-secret', ANTHROPIC_API_KEY: 'synthetic-key', CLAUDE_CONFIG_DIR: config });

    const result = createVersionRunner({ archive, env: () => env })(r.project.project);

    expect(result).toEqual(ok('2.1.7 (Claude Code)\n'));
    const probe = withoutOsVariables(readJson<Dump>(r.dir, 'probe.json'));
    expect(probe?.argv).toEqual(['--version']);
    expect(probe?.cwd).toBe(r.dir);
    expect(probe?.env).toEqual({
      PATH: env.PATH, HOME: env.HOME, USER: 'tester', LANG: 'C.UTF-8', TMPDIR: r.tmp, CLAUDE_CONFIG_DIR: config, [NAMES.internalEnv]: '1',
    });
  });

  // TP-136
  it('TP-136 reports a probe that fails as IO_ERROR', () => {
    const r = rig({ mode: 'valid', version: 'fail' });

    expect(createVersionRunner({ archive, env: () => sourceEnv(r.tmp) })(r.project.project)).toEqual(err('IO_ERROR'));
  });
});

describe('the search path of the child', () => {
  /** A folder in the project that holds a file named like the command. It stays outside every safe path. */
  function projectBin(r: Rig): string {
    const bin = join(r.project.root, 'bin');
    mkdirSync(bin);
    return bin;
  }

  it('gives the child and the version probe a PATH with no project folder, no relative entry and no empty entry', async () => {
    const r = rig({ mode: 'valid' });
    const safe = sourceEnv(r.tmp).PATH;
    const linked = join(privateFolder('links-'), 'bin');
    symlinkSync(projectBin(r), linked);
    const env = sourceEnv(r.tmp, { PATH: `${join(r.project.root, 'bin')}::bin:.:${linked}:${safe}` });

    const probed = createVersionRunner({ archive, env: () => env })(r.project.project);
    await finish(r, { env: () => env });

    expect(probed.ok).toBe(true);
    expect(withoutOsVariables(readJson<Dump>(r.dir, 'probe.json'))?.env.PATH).toBe(safe);
    expect(seen(r).env.PATH).toBe(safe);
  });

  it('keeps the entries that are safe, in their order', async () => {
    const r = rig({ mode: 'valid' });
    const first = privateFolder('first-');
    const env = sourceEnv(r.tmp, { PATH: `${first}:${projectBin(r)}:${NODE_DIR}:/usr/bin:/bin` });

    await finish(r, { env: () => env });

    expect(seen(r).env.PATH).toBe(`${first}:${NODE_DIR}:/usr/bin:/bin`);
  });

  const emptyCases: [string, (r: Rig) => string | undefined][] = [
    ['only a project folder', r => projectBin(r)],
    ['only a relative and an empty entry', () => 'bin::.'],
    ['a folder that does not exist', r => join(r.tmp, 'missing')],
    ['an empty value', () => ''],
    ['no value', () => undefined],
  ];

  it.each(emptyCases)('refuses the probe and the call before any start when the PATH holds %s', async (_title, make) => {
    const r = rig({ mode: 'valid' });
    const value = make(r);
    const env = (): EnvMap => ({ ...sourceEnv(r.tmp), PATH: value });
    const spawned = vi.fn<NonNullable<CuratorDeps['spawn']>>();

    expect(codeOf(createVersionRunner({ archive, env })(r.project.project))).toBe('UNTRUSTED_FILE');
    expect(codeOf(await finish(r, { env }))).toBe('UNTRUSTED_FILE');
    expect(codeOf(await finish(r, { env, version: () => ok('2.1.300 (Claude Code)\n'), spawn: spawned }))).toBe('UNTRUSTED_FILE');

    expect(spawned).not.toHaveBeenCalled();
    expect(ran(r, 'probe.json') || ran(r, 'dump.json')).toBe(false);
    expect(readdirSync(r.tmp)).toEqual([]);
  });
});

describe('the config folder of the child', () => {
  const leftOut: [string, (r: Rig) => string][] = [
    ['a relative folder', () => 'config'],
    ['a folder with a parent part', () => { const dir = privateFolder('config-'); return `${dir}/../${basename(dir)}`; }],
    ['a folder with a trailing slash', () => `${privateFolder('config-')}/`],
    ['a folder that does not exist', r => join(r.tmp, 'missing')],
    ['a folder in the project', r => { const dir = join(r.project.root, 'config'); mkdirSync(dir); return dir; }],
    ['a link to a folder in the project', r => {
      const dir = join(r.project.root, 'config');
      mkdirSync(dir);
      const link = join(privateFolder('links-'), 'config');
      symlinkSync(dir, link);
      return link;
    }],
    ['an empty value', () => ''],
  ];

  it('passes a folder outside the project to the child and the probe as its physical path', async () => {
    const r = rig({ mode: 'valid' });
    const config = privateFolder('config-');
    const link = join(privateFolder('links-'), 'config');
    symlinkSync(config, link);
    const env = sourceEnv(r.tmp, { CLAUDE_CONFIG_DIR: link });

    createVersionRunner({ archive, env: () => env })(r.project.project);
    await finish(r, { env: () => env });

    expect(withoutOsVariables(readJson<Dump>(r.dir, 'probe.json'))?.env.CLAUDE_CONFIG_DIR).toBe(config);
    expect(seen(r).env.CLAUDE_CONFIG_DIR).toBe(config);
  });

  it.each(leftOut)('leaves out %s and still runs', async (_title, make) => {
    const r = rig({ mode: 'valid' });
    const env = sourceEnv(r.tmp, { CLAUDE_CONFIG_DIR: make(r) });

    const probed = createVersionRunner({ archive, env: () => env })(r.project.project);
    const result = await finish(r, { env: () => env });

    expect(probed.ok).toBe(true);
    expect(result).toEqual({ ok: true, value: [] });
    expect(withoutOsVariables(readJson<Dump>(r.dir, 'probe.json'))?.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    expect(seen(r).env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });
});

describe('the working folder', () => {
  // TP-50
  it('TP-50 runs the child in a new, empty, private folder under the temp root and removes it after the call', async () => {
    const r = rig({ mode: 'valid' });

    await finish(r);
    const first = seen(r);
    await finish(r);
    const second = seen(r);

    for (const dump of [first, second]) {
      expect(dirname(dump.cwd)).toBe(r.tmp);
      expect(dump.cwd.startsWith(r.project.root)).toBe(false);
      expect(dump.cwdEntries).toEqual([]);
      expect(dump.cwdMode).toBe(0o700);
    }
    expect(second.cwd).not.toBe(first.cwd);
    expect(readdirSync(r.tmp)).toEqual([]);
  }, 50_000); // Git setup and two sequential probe and model runs.

  // TP-50
  it('TP-50 resolves a link to a safe temp root once, and gives the child the physical path that was checked', async () => {
    const r = rig({ mode: 'valid' });
    const links = privateFolder('links-');
    symlinkSync(r.tmp, join(links, 'tmp'));

    await finish(r, { env: () => sourceEnv(r.tmp, { TMPDIR: join(links, 'tmp') }) });

    expect(seen(r).env.TMPDIR).toBe(r.tmp);
    expect(dirname(seen(r).cwd)).toBe(r.tmp);
    expect(readdirSync(links)).toEqual(['tmp']);
  });

  // TP-50
  it('TP-50 removes the folder after a failed call too', async () => {
    const r = rig({ mode: 'sign-out' });

    expect(codeOf(await finish(r))).toBe('CURATION_SIGNED_OUT');

    expect(readdirSync(r.tmp)).toEqual([]);
  });

  // TP-50
  it('TP-50 removes what the child left, and a link in the folder never leads the removal outside it', async () => {
    const outside = privateFolder('outside-');
    writeFileSync(join(outside, 'keep.txt'), 'synthetic');
    const r = rig({ mode: 'litter', target: outside });

    expect(await finish(r)).toEqual({ ok: true, value: [] });

    expect(readdirSync(r.tmp)).toEqual([]);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('synthetic');
  });

  // TP-50
  it('TP-50 reports a folder that it cannot remove, and leaves it, when the child left a tree over the depth bound', async () => {
    const r = rig({ mode: 'deep' });

    expect(codeOf(await finish(r))).toBe('LIMIT_TOO_LARGE');

    expect(readdirSync(r.tmp)).toHaveLength(1);
  });

  // TP-50
  it('TP-50 removes the folder when the start of the child throws', async () => {
    const r = rig({ mode: 'valid' });

    const result = await finish(r, { spawn: () => { throw new Error('synthetic failure'); } });

    expect(result).toEqual(err('IO_ERROR'));
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  describe('TP-50 refuses an unsafe temp root with a safe code and starts nothing', () => {
    const unsafe: [string, (r: Rig) => EnvMap][] = [
      ['a relative path', r => sourceEnv(r.tmp, { TMPDIR: 'relative/tmp' })],
      ['a missing folder', r => sourceEnv(r.tmp, { TMPDIR: join(r.tmp, 'missing') })],
      ['a file', r => {
        const file = join(r.tmp, 'file');
        writeFileSync(file, 'synthetic');
        return sourceEnv(r.tmp, { TMPDIR: file });
      }],
      ['a folder inside the project', r => {
        const inside = join(r.project.root, 'scratch');
        mkdirSync(inside, { mode: 0o700 });
        return sourceEnv(r.tmp, { TMPDIR: inside });
      }],
      ['a link to a folder inside the project', r => {
        const inside = join(r.project.root, 'scratch');
        mkdirSync(inside, { mode: 0o700 });
        symlinkSync(inside, join(r.tmp, 'link'));
        return sourceEnv(r.tmp, { TMPDIR: join(r.tmp, 'link') });
      }],
      ['a folder that other accounts can write', r => {
        const open = join(r.tmp, 'open');
        mkdirSync(open);
        chmodSync(open, 0o777);
        return sourceEnv(r.tmp, { TMPDIR: open });
      }],
      ['a folder of the user that other accounts can write, also with the sticky bit', r => {
        const open = join(r.tmp, 'open');
        mkdirSync(open);
        chmodSync(open, 0o1777);
        return sourceEnv(r.tmp, { TMPDIR: open });
      }],
    ];

    it.each(unsafe)('%s', async (_title, makeEnv) => {
      const r = rig({ mode: 'valid' });
      const env = makeEnv(r);
      const before = readdirSync(r.tmp).sort();

      const result = await finish(r, { env: () => env });

      expect(codeOf(result)).toBe('UNTRUSTED_FILE');
      expect(ran(r, 'dump.json')).toBe(false);
      expect(readdirSync(r.tmp).sort()).toEqual(before);
    });
  });

  describe('TP-50 the temp root of a system with no TMPDIR, and a shared temp root that root owns', () => {
    const DIRECTORY = 0o040000;
    const ROOT = 0;
    const OPEN_STICKY = 0o1777;
    const OPEN = 0o777;

    afterEach(() => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    });

    interface View { readonly path: string; readonly uid: number; readonly mode: number }

    /** The check sees each path as a folder of the given owner and mode. The folders on the disk do not change. */
    function appearAs(...views: readonly View[]): void {
      const real = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, ...rest: never[]) => {
        const stat = real(target, ...rest);
        const view = views.find(candidate => candidate.path === target);
        return view === undefined
          ? stat
          : Object.create(stat, { uid: { value: BigInt(view.uid) }, mode: { value: BigInt(DIRECTORY | view.mode) } });
      }) as typeof fs.lstatSync);
      syncBuiltinESMExports();
    }

    const without = (r: Rig): EnvMap => { const { TMPDIR: _unset, ...rest } = sourceEnv(r.tmp); return rest; };

    it.each([
      ['an unset TMPDIR', without],
      ['an empty TMPDIR', (r: Rig) => sourceEnv(r.tmp, { TMPDIR: '' })],
    ])('TP-50 uses /tmp as the temp root for %s and removes its folder', async (_title, makeEnv) => {
      const r = rig({ mode: 'valid' });
      const shared = realpathSync('/tmp');

      const result = await finish(r, { env: () => makeEnv(r), nameSuffix: () => 'nodefaulttmp' });

      expect(result).toEqual({ ok: true, value: [] });
      expect(dirname(seen(r).cwd)).toBe(shared);
      expect(seen(r).env.TMPDIR).toBe(shared);
      expect(existsSync(join(shared, 'curation-nodefaulttmp'))).toBe(false);
    });

    it('TP-50 accepts a temp root that root owns when it has the sticky bit, and makes the folder as before', async () => {
      const r = rig({ mode: 'valid' });
      appearAs({ path: r.tmp, uid: ROOT, mode: OPEN_STICKY });

      const result = await finish(r);

      expect(result).toEqual({ ok: true, value: [] });
      expect(dirname(seen(r).cwd)).toBe(r.tmp);
      expect(seen(r).cwdMode).toBe(0o700);
      expect(readdirSync(r.tmp)).toEqual([]);
    });

    it('TP-50 refuses a temp root that root owns with other write and no sticky bit', async () => {
      const r = rig({ mode: 'valid' });
      appearAs({ path: r.tmp, uid: ROOT, mode: OPEN });

      expect(codeOf(await finish(r))).toBe('UNTRUSTED_FILE');

      expect(ran(r, 'dump.json')).toBe(false);
      expect(readdirSync(r.tmp)).toEqual([]);
    });

    it('TP-50 refuses a sticky temp root of root when a parent folder lets other accounts rename it', async () => {
      const r = rig({ mode: 'valid' });
      const sticky = join(r.tmp, 'shared');
      mkdirSync(sticky, { mode: 0o700 });
      appearAs({ path: sticky, uid: ROOT, mode: OPEN_STICKY }, { path: r.tmp, uid: ROOT, mode: OPEN });

      expect(codeOf(await finish(r, { env: () => sourceEnv(r.tmp, { TMPDIR: sticky }) }))).toBe('UNTRUSTED_FILE');

      expect(ran(r, 'dump.json')).toBe(false);
      expect(readdirSync(sticky)).toEqual([]);
    });
  });

  // TP-50
  it('TP-50 refuses a folder name that is not one plain name', async () => {
    const r = rig({ mode: 'valid' });

    expect(codeOf(await finish(r, { nameSuffix: () => '../escape' }))).toBe('BAD_INPUT');

    expect(ran(r, 'dump.json')).toBe(false);
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  // TP-52
  it('TP-52 starts the child with umask 077, so the files that it makes are private, and restores the umask of the caller', async () => {
    const r = rig({ mode: 'valid' });
    const before = process.umask(0o022);
    try {
      await finish(r);
      expect(process.umask()).toBe(0o022);
    } finally {
      process.umask(before);
    }

    expect(seen(r).umask).toBe(0o077);
    expect(statSync(join(r.dir, 'dump.json')).mode & 0o777).toBe(0o600);
  });
});

describe('the trusted executable', () => {
  // TP-53
  it('TP-53 starts the recorded file even when a different claude comes first on the search path', async () => {
    const r = rig({ mode: 'valid' });
    const decoy = fakeClaude({ mode: 'valid' });
    const env = sourceEnv(r.tmp, { PATH: `${decoy.dir}:${NODE_DIR}:/usr/bin:/bin` });

    expect(await finish(r, { env: () => env })).toEqual({ ok: true, value: [] });

    expect(ran(r, 'dump.json')).toBe(true);
    expect(existsSync(join(decoy.dir, 'dump.json')) || existsSync(join(decoy.dir, 'probe.json'))).toBe(false);
  });

  // TP-55
  describe('TP-55 refuses to probe or launch when the trusted record or the file fails its check', () => {
    const cases: [string, string, (r: Rig) => void][] = [
      ['the file was replaced by a copy', 'UNTRUSTED_FILE', r => {
        const copy = join(r.dir, 'copy');
        copyFileSync(r.path, copy);
        chmodSync(copy, 0o755);
        renameSync(copy, r.path);
      }],
      ['the record holds another inode', 'UNTRUSTED_FILE', r => {
        const record = recordOf(r);
        writeRecord(r, encodeInstallRecord({ ...record, ino: String(BigInt(record.ino) + 1n) }));
      }],
      ['the record is not valid', 'UNTRUSTED_FILE', r => { writeRecord(r, new TextEncoder().encode('not a record')); }],
      ['the record names a file in the project', 'UNTRUSTED_FILE', r => {
        writeRecord(r, encodeInstallRecord({ path: join(r.project.root, 'claude'), dev: '1', ino: '1' }));
      }],
      ['the file lost its mode', 'UNTRUSTED_FILE', r => { chmodSync(r.path, 0o775); }],
      ['the file is gone', 'NOT_FOUND', r => { rmSync(r.path); }],
    ];

    it.each(cases)('%s', async (_title, code, change) => {
      const r = rig({ mode: 'valid' });
      change(r);

      expect(codeOf(await finish(r))).toBe(code);
      expect(codeOf(createVersionRunner({ archive, env: () => sourceEnv(r.tmp) })(r.project.project))).toBe(code);

      expect(ran(r, 'probe.json')).toBe(false);
      expect(ran(r, 'dump.json')).toBe(false);
      expect(readdirSync(r.tmp)).toEqual([]);
    });

    it('there is no record', async () => {
      const r = rig({ mode: 'valid' }, { installed: false });

      expect(codeOf(await finish(r))).toBe('NOT_FOUND');
      expect(createVersionRunner({ archive, env: () => sourceEnv(r.tmp) })(r.project.project)).toEqual(err('NOT_FOUND'));
      expect(ran(r, 'probe.json') || ran(r, 'dump.json')).toBe(false);
    });

    it('the file is swapped after the version probe: the launch check still refuses', async () => {
      const r = rig({ mode: 'valid' });
      const swap = (): ReturnType<VersionRunner> => {
        const probed = createVersionRunner({ archive, env: () => sourceEnv(r.tmp) })(r.project.project);
        const copy = join(r.dir, 'copy');
        copyFileSync(r.path, copy);
        chmodSync(copy, 0o755);
        renameSync(copy, r.path);
        return probed;
      };

      expect(codeOf(await finish(r, { version: swap }))).toBe('UNTRUSTED_FILE');
      expect(ran(r, 'dump.json')).toBe(false);
    });
  });

  // TP-56
  describe('TP-56 refuses model work for an unsupported or unreadable version', () => {
    it.each([
      { title: '2.1.285 (Claude Code)', version: '2.1.285 (Claude Code)', code: 'CURATION_VERSION' },
      { title: '1.0.0', version: '1.0.0', code: 'CURATION_VERSION' },
      { title: 'hello world', version: 'hello world', code: 'CURATION_VERSION' },
      { title: '2.1.300; run', version: '2.1.300; run', code: 'CURATION_VERSION' },
      { title: 'fail', version: 'fail', code: 'IO_ERROR' },
      { title: 'a version number and 5,000 more characters', version: `2.1.300 ${'x'.repeat(5_000)}`, code: 'IO_ERROR' },
      { title: 'a probe that does not end', version: 'hang', code: 'IO_ERROR' },
    ])('a version text of $title is $code', async ({ version, code }) => {
      const budgetMs = 15_000;
      const elapsed = await bestOf(budgetMs, async () => {
        const r = rig({ mode: 'valid', version });
        const start = performance.now();
        expect(codeOf(await finish(r))).toBe(code);
        const wallMs = performance.now() - start;
        expect(ran(r, 'probe.json')).toBe(true);
        expect(ran(r, 'dump.json')).toBe(false);
        expect(readdirSync(r.tmp)).toEqual([]);
        return wallMs;
      });
      // The fake probe waits 20 seconds. Only the probe deadline can end it within this bound.
      expect(elapsed).toBeLessThan(budgetMs);
    });

    it('launches at the version floor', async () => {
      const r = rig({ mode: 'valid', version: `${MIN_CLAUDE_VERSION} (Claude Code)` });

      expect(await finish(r)).toEqual({ ok: true, value: [] });
      expect(ran(r, 'dump.json')).toBe(true);
    });
  });
});

describe('the stdout cap', () => {
  // TP-24
  it('TP-24 stops a child whose stdout goes over 64 KB and refuses before any parse', async () => {
    const budgetMs = 3_000;
    const elapsed = await bestOf(budgetMs, async () => {
      const r = rig({ mode: 'oversize' });
      const scanSecrets = vi.fn(archive.scanSecrets);
      const start = performance.now();
      const result = await finish(r, { archive: { ...archive, scanSecrets } });
      const wallMs = performance.now() - start;

      expect(codeOf(result)).toBe('CURATION_LIMIT');
      expect(alive(seen(r).pid)).toBe(false);
      expect(scanSecrets).not.toHaveBeenCalled();
      expect(readdirSync(r.tmp)).toEqual([]);
      return wallMs;
    });
    // The fake would hang for 20 seconds. The cap stops it with the termination signal.
    expect(elapsed).toBeLessThan(budgetMs);
  }, 60_000);

  // TP-24
  it('TP-24 does not refuse a stdout of exactly 64 KB for its size', async () => {
    const r = rig({ mode: 'exact-cap' });

    expect(codeOf(await finish(r))).toBe('CURATION_SCHEMA');
  });
});

describe('failures of the child map to one safe code', () => {
  // TP-27 TP-32
  it.each([
    ['sign-out', 'CURATION_SIGNED_OUT'],
    ['usage-limit', 'CURATION_USAGE_LIMIT'],
    ['max-turns', 'CURATION_MAX_TURNS'],
    ['refusal', 'CURATION_REFUSED'],
    ['error-envelope', 'IO_ERROR'],
    ['invalid-json', 'CURATION_SCHEMA'],
  ])('a child in the %s mode gives %s', async (mode, code) => {
    const r = rig({ mode });

    expect(codeOf(await finish(r))).toBe(code);
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  // TP-32
  it.each(['sign-out', 'usage-limit', 'error-envelope'])('TP-32 echoes no stdout text in the error or in the error log for the %s mode', async mode => {
    const r = rig({ mode });

    const result = await finish(r);

    expect(JSON.stringify(result)).not.toContain('synthetic-marker');
    const code = codeOf(result);
    expect(logCurationError(r.project.project, { code }).ok).toBe(true);
    const log = readFileSync(join(r.project.curationDir, NAMES.errorLog), 'utf8');
    expect(log).toContain(code);
    expect(log).not.toContain('synthetic-marker');
  });

  it('AC-6 reports a child that cannot start, with an error event and a close event, as IO_ERROR', async () => {
    const r = rig({ mode: 'valid' });
    const { child, events } = stuckChild();

    const result = await finish(r, { spawn: () => {
      queueMicrotask(() => {
        events.emit('error', new Error('synthetic failure'));
        events.emit('close', -2, null);
      });
      return child;
    } });

    expect(result).toEqual(err('IO_ERROR'));
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it('AC-6 reports a nonzero exit with no known cause as IO_ERROR', async () => {
    expect(await finish(rig({ mode: 'unknown-mode' }))).toEqual(err('IO_ERROR'));
  });

  it('AC-6 refuses unusable limits before any start', async () => {
    for (const limits of [{ runMs: 0, killMs: 10 }, { runMs: 10, killMs: -1 }, { runMs: Number.NaN, killMs: 10 }]) {
      const r = rig({ mode: 'valid' });

      expect(codeOf(await finish(r, { limits }))).toBe('BAD_INPUT');
      expect(ran(r, 'probe.json') || ran(r, 'dump.json')).toBe(false);
    }
  });
});

/** A child that never exits unless the test emits its events, and ignores both signals. Its `kill` records the signals. */
function stuckChild(): { readonly child: ChildLike; readonly kills: string[]; readonly events: EventEmitter } {
  const kills: string[] = [];
  const events = new EventEmitter();
  const child = Object.assign(events, {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: (signal: string): boolean => { kills.push(signal); return true; },
  });
  return { child: child as unknown as ChildLike, kills, events };
}

const windowsLibraries = () => ['D:\\Windows\\SYSTEM32\\NTDLL.DLL'];

describe('the Windows tree stop', () => {
  it('uses the Windows system folder on its installed drive', () => {
    const start = vi.fn(() => ({ status: 0 }));
    vi.stubEnv('SystemRoot', 'C:\\Projects\\notes');
    try {
      expect(stopWindowsTree(windowsLibraries, start)(123)).toBe(true);
      expect(start).toHaveBeenCalledWith('D:\\Windows\\SYSTEM32\\taskkill.exe', ['/PID', '123', '/T', '/F'],
        expect.objectContaining({ cwd: 'D:\\Windows\\SYSTEM32', env: { SystemRoot: 'D:\\Windows' } }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('starts nothing when the Windows system folder is not available', () => {
    const start = vi.fn(() => ({ status: 0 }));
    const libraries = () => [
      'System32\\ntdll.dll', '\\\\server\\Windows\\System32\\ntdll.dll', 'D:\\Windows\\..\\System32\\ntdll.dll',
      'D:\\Windows\\System32\\ntdll.dll.bak', 'D:\\Windows\\System\\ntdll.dll',
    ];

    expect(stopWindowsTree(libraries, start)(123)).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it.each([[0, true], [128, false], [1, false], [null, false]] as const)(
    'reports the outcome of the tree stop for exit status %s', (status, expected) => {
      expect(stopWindowsTree(windowsLibraries, () => ({ status }))(123)).toBe(expected);
    },
  );

  it.each([
    ['an error', { status: 0, error: new Error('Could not start the tree stop') }],
    ['a time-out', { status: null, error: Object.assign(new Error('Tree stop took too long'), { code: 'ETIMEDOUT' }) }],
  ] as const)('reports a failed tree stop after %s', (_title, result) => {
    expect(stopWindowsTree(windowsLibraries, () => result)(123)).toBe(false);
  });
});

describe('the Windows stop handle', () => {
  it('leaves time to release the claim after both tree stop attempts and waits', async () => {
    const { child } = stuckChild();
    const processState = Object.assign(child, { pid: 123, exitCode: null, signalCode: null });
    const timers: { fn: () => void; ms: number }[] = [];
    const stopTimes: number[] = [];
    const stopTree = stopWindowsTree(windowsLibraries, (_file, _args, { timeout }) => {
      stopTimes.push(timeout ?? Infinity);
      return { status: 1 };
    });
    const run = watch(processState, '', {
      system: 'windows', stopTree, runner: CLAUDE_CODE,
      timers: { set: (fn, ms) => { timers.push({ fn, ms }); return () => undefined; } },
      limits: { ...defaultCuratorLimits('windows'), runMs: 100 },
    });

    const stopped = run.stop();
    timers[1]?.fn();
    timers[2]?.fn();

    expect(await stopped).toEqual(err('IO_ERROR'));
    const waits = timers.slice(1).map(({ ms }) => ms);
    expect([...stopTimes, ...waits].reduce((sum, ms) => sum + ms, 0)).toBeLessThan(RELEASE_WAIT_MS - PURGE_POLL_MS);
    expect([...stopTimes, ...waits]).toEqual([3_000, 3_000, 3_000, 3_000]);
  });

  it.each([
    { title: 'reports an error when neither tree stop works', first: false, second: false, expected: { kind: 'unconfirmed' } },
    { title: 'confirms the stop when the second tree stop works', first: false, second: true, expected: { kind: 'closed', code: 0 } },
    { title: 'confirms the stop when only the first tree stop works', first: true, second: false, expected: { kind: 'closed', code: 0 } },
    { title: 'confirms the stop when the first tree stop works before the retry', first: true, second: undefined, expected: { kind: 'closed', code: 0 } },
  ])('$title', async ({ first, second, expected }) => {
    const { child, events } = stuckChild();
    const processState = Object.assign(child, { pid: 123, exitCode: null, signalCode: null });
    const start = vi.fn(() => ({ status: second ? 0 : 128 })).mockReturnValueOnce({ status: first ? 0 : 1 });
    const stopTree = stopWindowsTree(windowsLibraries, start);
    const timers: (() => void)[] = [];
    const run = watch(processState, '', {
      system: 'windows', stopTree, runner: CLAUDE_CODE,
      timers: { set: fn => { timers.push(fn); return () => undefined; } }, limits: { runMs: 100, killMs: 10 },
    });

    const stopped = run.stop();
    if (second !== undefined) timers[1]?.();
    events.emit('close', 0);

    expect(start).toHaveBeenCalledTimes(second === undefined ? 1 : 2);
    expect(await run.exit).toEqual(expected);
    expect(await stopped).toEqual(expected.kind === 'closed' ? ok(undefined) : err('IO_ERROR'));
  });

  it('confirms a program exit with no tree stop', async () => {
    const { child, events } = stuckChild();
    const processState = Object.assign(child, { pid: 123, exitCode: null, signalCode: null });
    const stopTree = vi.fn(() => false);
    const run = watch(processState, '', {
      system: 'windows', stopTree, runner: CLAUDE_CODE,
      timers: { set: () => () => undefined }, limits: { runMs: 100, killMs: 10 },
    });

    events.emit('close', 0);

    expect(await run.exit).toEqual({ kind: 'closed', code: 0 });
    expect(await run.stop()).toEqual(ok(undefined));
    expect(stopTree).not.toHaveBeenCalled();
  });

  it.each([false, true])('does not reuse the process ID after exit (exit before first stop: %s)', async exited => {
    const { child, events, kills } = stuckChild();
    const processState = Object.assign(child, { pid: 123, exitCode: exited ? 0 : null, signalCode: null });
    const stopTree = vi.fn(() => true);
    const timers: (() => void)[] = [];
    const run = watch(processState, '', {
      system: 'windows', stopTree, runner: CLAUDE_CODE,
      timers: { set: fn => { timers.push(fn); return () => undefined; } }, limits: { runMs: 100, killMs: 10 },
    });
    const stopped = run.stop();
    expect(stopTree.mock.calls).toEqual(exited ? [] : [[123]]);

    processState.exitCode = 0;
    timers[1]?.();
    expect(stopTree.mock.calls).toEqual(exited ? [] : [[123]]);
    expect(kills).toEqual([]);
    events.emit('close', 0);
    expect(await stopped).toEqual(exited ? err('IO_ERROR') : ok(undefined));
  });

  it.each([
    { pid: 123, signalCode: 'SIGTERM' as const, expected: err('IO_ERROR') },
    { pid: undefined, signalCode: null, expected: ok(undefined) },
    { pid: 0, signalCode: null, expected: ok(undefined) },
    { pid: -1, signalCode: null, expected: ok(undefined) },
    { pid: 1.5, signalCode: null, expected: ok(undefined) },
  ])('does not stop a tree without a live process ID: %o', async ({ expected, ...state }) => {
    const { child, events, kills } = stuckChild();
    const processState = Object.assign(child, { ...state, exitCode: null });
    const stopTree = vi.fn(() => true);
    const run = watch(processState, '', {
      system: 'windows', stopTree, runner: CLAUDE_CODE,
      timers: { set: () => () => undefined }, limits: { runMs: 100, killMs: 10 },
    });
    const stopped = run.stop();
    events.emit('close', null);
    expect(await stopped).toEqual(expected);
    expect(stopTree).not.toHaveBeenCalled();
    expect(kills).toEqual([]);
  });

  it('tries the tree again before forcing the root and bounds the wait for exit', async () => {
    const { child, kills } = stuckChild();
    const processState = Object.assign(child, { pid: 123, exitCode: null, signalCode: null });
    const attempts: number[] = [];
    const timers: (() => void)[] = [];
    const run = watch(processState, '', {
      system: 'windows', stopTree: pid => { expect(kills).toEqual([]); attempts.push(pid); return true; }, runner: CLAUDE_CODE,
      timers: { set: fn => { timers.push(fn); return () => undefined; } }, limits: { runMs: 100, killMs: 10 },
    });
    const stopped = run.stop();
    expect(attempts).toEqual([123]);
    timers[1]?.();
    expect(attempts).toEqual([123, 123]);
    expect(kills).toEqual(['SIGKILL']);
    timers[2]?.();
    expect(await stopped).toEqual(err('IO_ERROR'));
  });
});

describe('the time limit and the stop handle', () => {
  // TP-57
  it('TP-57 ends a child that runs too long with the termination signal and no forced stop', async () => {
    const budgetMs = 5_000;
    const elapsed = await bestOf(budgetMs, async () => {
      const r = rig({ mode: 'slow' });
      const start = performance.now();
      const result = await finish(r, { limits: { runMs: 1_500, killMs: 6_000 } });
      const wallMs = performance.now() - start;

      expect(codeOf(result)).toBe('CURATION_TIMEOUT');
      expect(readdirSync(r.tmp)).toEqual([]);
      if (!ran(r, 'dump.json')) return false;
      expect(alive(seen(r).pid)).toBe(false);
      return wallMs;
    });
    // The budget is below runMs + killMs. A forced stop after the grace time fails this check.
    expect(elapsed).toBeLessThan(budgetMs);
  }, 40_000);

  // TP-57
  it('TP-57 stops a child that ignores the termination signal with a forced stop after the grace time', async () => {
    const budgetMs = 5_000;
    const elapsed = await bestOf(budgetMs, async () => {
      const r = rig({ mode: 'stubborn' });
      const start = performance.now();
      const result = await finish(r, { limits: { runMs: 1_500, killMs: 300 } });
      const wallMs = performance.now() - start;

      expect(codeOf(result)).toBe('CURATION_TIMEOUT');
      expect(readdirSync(r.tmp)).toEqual([]);
      // A child that started too late for the time limit shows nothing about the forced stop.
      if (!ran(r, 'dump.json')) return false;
      expect(existsSync(join(r.dir, 'term-seen'))).toBe(true);
      expect(alive(seen(r).pid)).toBe(false);
      return wallMs;
    });
    expect(elapsed).toBeLessThan(budgetMs);
  }, 40_000);

  // TP-57
  it('TP-57 gives up with a code, and does not wait for ever, when the exit is never confirmed', async () => {
    const budgetMs = 2_000;
    const elapsed = await bestOf(budgetMs, async () => {
      const r = rig({ mode: 'valid' });
      const { child, kills } = stuckChild();
      const start = performance.now();
      const result = await finish(r, { spawn: () => child, limits: { runMs: 40, killMs: 40 } });
      const wallMs = performance.now() - start;

      expect(result).toEqual(err('IO_ERROR'));
      expect(kills).toEqual(['SIGTERM', 'SIGKILL']);
      expect(readdirSync(r.tmp)).toEqual([]);
      return wallMs;
    });
    expect(elapsed).toBeLessThan(budgetMs);
  });

  it('AC-10 stops a running child on request, confirms its exit, and marks the call stale', async () => {
    const r = rig({ mode: 'slow' });
    const run = begin(r);
    const { pid } = await untilStarted(r);

    const stopped = await run.stop();

    expect(stopped).toEqual(ok(undefined));
    expect(alive(pid)).toBe(false);
    expect(codeOf(await run.result)).toBe('CURATION_STALE');
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it('AC-10 stops a child that ignores the termination signal and confirms the exit only after the forced stop', async () => {
    const r = rig({ mode: 'stubborn' });
    const run = begin(r, { limits: { ...NORMAL, killMs: 300 } });
    const { pid } = await untilStarted(r);

    expect(await run.stop()).toEqual(ok(undefined));

    expect(alive(pid)).toBe(false);
    expect(codeOf(await run.result)).toBe('CURATION_STALE');
  });

  it('AC-10 answers two stop requests with one confirmed exit', async () => {
    const r = rig({ mode: 'slow' });
    const run = begin(r);
    const { pid } = await untilStarted(r);

    expect(await Promise.all([run.stop(), run.stop()])).toEqual([ok(undefined), ok(undefined)]);
    expect(alive(pid)).toBe(false);
  });

  it('AC-10 reports a stop whose exit is not confirmed, within the bound', async () => {
    const r = rig({ mode: 'valid' });
    const { child } = stuckChild();
    const run = begin(r, { spawn: () => child, limits: { runMs: 8_000, killMs: 40 } });

    expect(await run.stop()).toEqual(err('IO_ERROR'));
    expect(await run.result).toEqual(err('IO_ERROR'));
  });

  it('AC-10 treats a stop after the call ended as done', async () => {
    const r = rig({ mode: 'valid' });
    const run = begin(r);
    await run.result;

    expect(await run.stop()).toEqual(ok(undefined));
  });

  it('AC-10 returns a stop handle that does nothing for a call that never started', async () => {
    const r = rig({ mode: 'valid' }, { installed: false });
    const run = begin(r);

    expect(await run.stop()).toEqual(ok(undefined));
    expect(codeOf(await run.result)).toBe('NOT_FOUND');
  });
});

describe('the runner table', () => {
  const claude = runnerOf('claude-code');
  const known = (): Runner => {
    if (claude === undefined) throw new Error('no row of Claude Code');
    return claude;
  };

  it('holds one row, of Claude Code, with every cell filled', () => {
    expect(RUNNERS.map(row => row.agent)).toEqual(['claude-code']);
    expect(claude).toBe(RUNNERS[0]);
    expect(Object.values(known())).not.toContain(undefined);
    expect(known()).toMatchObject({
      program: 'claude', company: 'Anthropic', minVersion: MIN_CLAUDE_VERSION, defaultModel: null,
      liveTested: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u),
    });
  });

  it.each(['codex', 'pi', 'gemini-cli', '', '__proto__', 'constructor'])('gives no row for %j', agent => {
    expect(runnerOf(agent)).toBeUndefined();
  });

  it.each(['2.1.353 (Claude Code)', '2.1.354 (Claude Code)'])('gives exactly the text arguments and environment in %s', async version => {
    const r = rig({ mode: 'valid', version });
    const config = privateFolder('config-');
    const source = sourceEnv(r.tmp, { CLAUDE_CONFIG_DIR: config, CODEX_HOME: config, ANTHROPIC_API_KEY: 'synthetic-key' });

    await finish(r, { env: () => source, runner: known() });

    expect(seen(r).argv).toEqual(CURATOR_ARGV);
    expect(seen(r).env).toEqual({
      PATH: source.PATH, HOME: source.HOME, USER: 'tester', LANG: 'C.UTF-8', TMPDIR: r.tmp, CLAUDE_CONFIG_DIR: config,
      [NAMES.internalEnv]: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    });
  });

  it('asks the record check of the deps, for the version probe and for the launch', async () => {
    const r = rig({ mode: 'valid' });
    const asked: string[] = [];

    const result = await finish(r, { trusted: p => {
      asked.push(p.root);
      return err('UNTRUSTED_FILE');
    } });

    expect(codeOf(result)).toBe('UNTRUSTED_FILE');
    expect(asked).toEqual([r.project.project.root]);
    expect(ran(r, 'probe.json') || ran(r, 'dump.json')).toBe(false);
  });

  it('takes no draft, which has no date of a live test', () => {
    const { liveTested: _liveTested, ...draft } = known();
    // @ts-expect-error -- a draft is no runner of a call.
    const deps: Pick<CuratorDeps, 'runner'> = { runner: draft };

    expect(deps.runner).not.toHaveProperty('liveTested');
  });
});

// ---- Codex, from its draft, with the fake `codex` ----

const CODEX_FIXTURE = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
/** A full row from the draft. The date is no record of a live test. */
const CODEX_ROW: Runner = { ...CODEX_DRAFT, liveTested: '2000-01-01' };
const CODEX_OFF = [
  'hooks', 'shell_tool', 'unified_exec', 'plugins', 'apps', 'image_generation', 'multi_agent', 'goals', 'browser_use',
  'computer_use', 'view_image', 'tool_suggest', 'sleep_tool', 'daemon_auto_start',
];
const codexArgv = (schemaFile: string, model: string): readonly string[] => [
  'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
  '--sandbox', 'read-only', '--color', 'never',
  ...CODEX_OFF.flatMap(feature => ['--disable', feature]),
  '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0', '-c', 'mcp_servers={}',
  '-c', 'check_for_update_on_startup=false', '-c', 'analytics.enabled=false',
  '-c', `developer_instructions=${JSON.stringify(SYSTEM_PROMPT)}`,
  '-m', model, '--output-schema', schemaFile, '-',
];

/** One output line of `codex exec --json`. */
const line = (event: Record<string, unknown>): string => JSON.stringify(event);
const message = (text: string): string => line({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text } });
const COMPLETED = line({ type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 100, output_tokens: 30 } });
const EMPTY = '{"deltas":[]}';
const toolItem = (type: string): string => line({ type: 'item.started', item: { id: 't', type, command: 'echo café' } });

interface CodexDump extends Dump {
  readonly schema: string;
  readonly schemaMode: number;
}

interface CodexRig extends Rig {
  readonly deps: Pick<CuratorDeps, 'runner' | 'trusted'>;
}

/** A project and a fake program of `runner`, whose record the deps check in place of the install record. */
function draftRig(runner: Runner, fixture: string, config: Readonly<Record<string, unknown>>): CodexRig {
  const project = createTestProject();
  const dir = privateFolder('tools-');
  const path = join(dir, runner.program);
  copyFileSync(fixture, path);
  chmodSync(path, 0o755);
  writeFileSync(join(dir, 'mode.json'), JSON.stringify(config));
  expect(install(project.project, installDeps(fakeClaude({}).dir)).ok).toBe(true);
  return { project, dir, path, tmp: privateFolder('tmp-'), deps: { runner, trusted: p => executable.executableIdentity(p, archive, path) } };
}

const codexRig = (config: Readonly<Record<string, unknown>>): CodexRig => draftRig(CODEX_ROW, CODEX_FIXTURE, config);

const codex = (r: CodexRig, over: Partial<CuratorDeps> = {}, batch?: PackedBatch): Promise<ShellResult<unknown>> =>
  finish(r, { ...r.deps, ...over }, batch);
const codexDump = (r: CodexRig): CodexDump => {
  const dump = dumpOf(r) as CodexDump | undefined;
  if (dump === undefined) throw new Error('The fake child did not start');
  return dump;
};
const statusOf = (r: CodexRig): Dump | undefined => withoutOsVariables(readJson<Dump>(r.dir, 'status.json'));
const callLog = (r: CodexRig): string => {
  const path = join(r.project.curationDir, NAMES.curatorCallLog);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
};
const checkNames = (result: ShellResult<unknown>): readonly string[] =>
  (refusalsIn(result)?.reasons ?? []).map(reason => reason.check);

/** A saved model name belongs to the fixed runner, so the project gets the record of this one first. */
function fixRunner(r: CodexRig, agent: 'codex' | 'pi'): void {
  const bytes = encodeRunnerRecord({ kind: 'fixed', agent, path: `/opt/tool/${agent}`, dev: '1', ino: '1' });
  unwrap(archive.writeAnchorSibling(r.project.project, RUNNER_RECORD_NAME, bytes));
}

describe('the mode of a model call', () => {
  const id = 'wish-abc123def456';
  const batch = { ...batchOf(), mode: 'check' as const, stdin: '{"check":[],"active":[],"events":[]}', sentItemIds: new Set([id]) };

  it('gives Codex the check prompt, a strict check form and a check reader', async () => {
    const text = JSON.stringify({ answers: [{ id, answer: 'repair', fields: { title: null, line: 'Use a small box.', body: null, why: null } }] });
    const r = codexRig({ mode: 'script', lines: [message(text), COMPLETED] });

    expect(await codex(r, {}, batch)).toEqual(ok({ mode: 'check', verdicts: new Map([[id, { kind: 'repair', fields: { line: 'Use a small box.' } }]]) }));

    const dump = codexDump(r);
    const prompt = dump.argv.find(arg => arg.startsWith('developer_instructions='))?.slice('developer_instructions='.length);
    expect(JSON.parse(prompt ?? 'null')).toContain('Stop at the first "no"');
    expect(String(JSON.parse(prompt ?? 'null')).length).toBeLessThanOrEqual(3_000);
    expect(dump.stdin).toBe(batch.stdin);
    expect(JSON.parse(dump.schema)).toMatchObject({ required: ['answers'], properties: { answers: { type: 'array' } } });
  });

  it.each([
    [[], { kind: 'wait' }],
    [[{ id, answer: 'maybe' }], { kind: 'wait' }],
    [[{ id, answer: 'repair', fields: {} }], { kind: 'wait' }],
    [[{ id, answer: 'repair', fields: { line: 'git status' } }], { kind: 'wait' }],
    [[{ id, answer: 'drop', question: 2 }], { kind: 'drop', reason: 'The rule does not last beyond this work.' }],
  ])('gives the verdict for answers %j', async (answers, verdict) => {
    const r = codexRig({ mode: 'script', lines: [message(JSON.stringify({ answers })), COMPLETED] });

    expect(await codex(r, {}, batch)).toEqual(ok({ mode: 'check', verdicts: new Map([[id, verdict]]) }));
  });

  it.each([
    [{ id: 'other-abc123def456', answer: 'keep' }],
    [{ id, answer: 'wait' }],
  ])('rejects a good verdict in the same reply as %j', async (extra) => {
    const text = JSON.stringify({ answers: [{ id, answer: 'keep' }, extra] });
    const r = codexRig({ mode: 'script', lines: [message(text), COMPLETED] });

    expect(await codex(r, {}, batch)).toMatchObject({ ok: false, error: { code: 'CURATION_EVIDENCE' } });
  });
});

describe('the draft of Codex', () => {
  it('is no row of the table', () => {
    expect(runnerOf('codex')).toBeUndefined();
    expect(CODEX_DRAFT).not.toHaveProperty('liveTested');
    expect(CODEX_DRAFT).toMatchObject({
      agent: 'codex', program: 'codex', company: 'OpenAI', minVersion: '0.180.0', defaultModel: 'gpt-6-luna',
      env: { configDirVariable: 'CODEX_HOME', switches: {} },
    });
  });

  it('starts with exactly its arguments, and the pack goes on stdin only', async () => {
    const marker = 'zq-synthetic-event-text';
    const r = codexRig({ mode: 'valid' });
    const batch = batchOf(`Never mock the store ${marker}.`);

    expect(await codex(r, {}, batch)).toEqual({ ok: true, value: [] });

    const dump = codexDump(r);
    expect(dump.argv).toEqual(codexArgv(join(dump.cwd, 'answer-schema.json'), 'gpt-6-luna'));
    expect(dump.stdin).toBe(batch.stdin);
    expect(dump.argv.join('\n')).not.toContain(marker);
    expect(Object.values(dump.env).join('\n')).not.toContain(marker);
    expect(dump.schema).not.toContain(marker);
    expect(dirname(dump.cwd)).toBe(r.tmp);
  });

  it('gives the saved model of the project in place of its default', async () => {
    const r = codexRig({ mode: 'valid' });
    const access = { archive, stages: noStages, busyMs: 500 };
    fixRunner(r, 'codex');
    expect(setCuratorModel(r.project.project, unwrap(parseCuratorModel('synthetic-model')), access)).toEqual(ok(true));

    await codex(r);

    expect(after(codexDump(r).argv, '-m')).toBe('synthetic-model');
  });

  it('writes a schema file with each key required, mode 0600, and REPLY_SCHEMA stays as it is', async () => {
    const r = codexRig({ mode: 'valid' });
    const before = JSON.stringify(REPLY_SCHEMA);

    await codex(r);

    const dump = codexDump(r);
    expect(dump.schemaMode).toBe(0o600);
    const objects: Record<string, unknown>[] = [];
    const walk = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return;
      if ('properties' in value) objects.push(value as Record<string, unknown>);
      Object.values(value).forEach(walk);
    };
    walk(JSON.parse(dump.schema));
    expect(objects.length).toBeGreaterThan(7);
    for (const object of objects) {
      expect(object.required ?? []).toEqual(Object.keys(object.properties as object));
      expect(object.additionalProperties).toBe(false);
    }
    const notes = (JSON.parse(dump.schema) as { properties: { deltas: { items: { anyOf: { properties: Record<string, unknown> }[] } } } })
      .properties.deltas.items.anyOf;
    const applied = notes.find(note => (note.properties.kind as { const: string }).const === 'applied');
    expect(applied?.properties.reason).toEqual({ anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] });
    expect(applied?.properties.itemId).toEqual({ type: 'string', minLength: 1 });
    expect(JSON.stringify(REPLY_SCHEMA)).toBe(before);
  });

  it.each([
    ['a good run', { mode: 'valid' }, 'ok'],
    ['a failed run', { mode: 'script', lines: [], exit: 1 }, 'IO_ERROR'],
  ])('removes the schema file and the folder after %s', async (_title, config, code) => {
    const r = codexRig(config);

    const result = await codex(r);

    expect(codeOf(result)).toBe(code);
    expect(codexDump(r).schemaMode).toBe(0o600);
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it('removes the schema file and the folder after a time-out', async () => {
    const budgetMs = 5_000;
    const elapsed = await bestOf(budgetMs, async () => {
      const r = codexRig({ mode: 'slow' });
      const start = performance.now();
      const result = await codex(r, { limits: { runMs: 1_500, killMs: 300 } });
      const wallMs = performance.now() - start;

      expect(codeOf(result)).toBe('CURATION_TIMEOUT');
      expect(readdirSync(r.tmp)).toEqual([]);
      // A child that started too late for the time limit never saw the schema file.
      if (!ran(r, 'dump.json')) return false;
      expect(codexDump(r).schemaMode).toBe(0o600);
      return wallMs;
    });
    expect(elapsed).toBeLessThan(budgetMs);
  }, 40_000);

  it('removes the schema file and the folder after a stop', async () => {
    const r = codexRig({ mode: 'slow' });
    const run = begin(r, r.deps);
    await untilStarted(r);

    expect(await run.stop()).toEqual(ok(undefined));

    expect(codeOf(await run.result)).toBe('CURATION_STALE');
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it.each(['codex-cli 0.179.9', '0.180.0', 'codex-cli 0.180.0-alpha.1', 'codex 0.181.0'])(
    'refuses the version output %j before the sign-in check', async version => {
      const r = codexRig({ mode: 'valid', version });

      expect(codeOf(await codex(r))).toBe('CURATION_VERSION');
      expect(ran(r, 'dump.json')).toBe(false);
      expect(statusOf(r)).toBeUndefined();
    },
  );

  it('gives the model call, the version probe and the status command the allow list only', async () => {
    const r = codexRig({ mode: 'valid' });
    const config = privateFolder('config-');
    const source = sourceEnv(r.tmp, {
      CODEX_HOME: config, OPENAI_API_KEY: 'synthetic-key', CODEX_API_KEY: 'synthetic-key', OPENAI_BASE_URL: 'http://127.0.0.1:1',
      ANTHROPIC_API_KEY: 'synthetic-key', CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_PROJECT_DIR: r.project.root,
      HTTPS_PROXY: 'http://127.0.0.1:2', SECRET_TOKEN: 'synthetic-secret',
    });
    const allowed = {
      PATH: source.PATH, HOME: source.HOME, USER: 'tester', LANG: 'C.UTF-8', TMPDIR: r.tmp, CODEX_HOME: config,
      [NAMES.internalEnv]: '1',
    };

    await codex(r, { env: () => source });

    expect(codexDump(r).env).toEqual(allowed);
    expect(statusOf(r)?.env).toEqual(allowed);
    expect(withoutOsVariables(readJson<Dump>(r.dir, 'probe.json'))?.env).toEqual(allowed);
  });

  it.each([
    ['a relative path', (_r: CodexRig) => 'codex-home'],
    ['a folder in the project', (r: CodexRig) => r.project.root],
    ['a folder that is not there', (r: CodexRig) => join(r.tmp, 'none')],
  ])('leaves out a CODEX_HOME that is %s', async (_title, value) => {
    const r = codexRig({ mode: 'valid' });

    await codex(r, { env: () => sourceEnv(r.tmp, { CODEX_HOME: value(r) }) });

    expect(codexDump(r).env).not.toHaveProperty('CODEX_HOME');
  });
});

describe('the sign-in check of Codex', () => {
  it('runs `codex login status` before the launch check, with no shell and with the environment of the call', async () => {
    const r = codexRig({ mode: 'valid' });
    const seenAtCheck: (Dump | undefined)[] = [];

    const run = runCurator({
      p: r.project.project, batch: batchOf(), checkLaunch: () => { seenAtCheck.push(statusOf(r)); return ok(undefined); },
    }, { archive, env: () => sourceEnv(r.tmp), limits: NORMAL, ...r.deps });

    expect(codeOf(await run.result)).toBe('ok');
    expect(seenAtCheck[0]?.argv).toEqual(['login', 'status']);
    expect(seenAtCheck[0]?.env).toEqual(codexDump(r).env);
  });

  it.each([
    ['says not logged in on stderr', 'signed-out', 'CURATION_SIGNED_OUT'],
    ['says not logged in on stdout', 'signed-out-on-stdout', 'CURATION_SIGNED_OUT'],
    ['fails with other words', 'other-words', 'IO_ERROR'],
    ['fails with another exit code', 'other-exit', 'IO_ERROR'],
    ['hangs', 'hang', 'IO_ERROR'],
  ])('starts no model call, asks no launch check and writes no log line when the status command %s', async (_title, status, code) => {
    const r = codexRig({ mode: 'valid', status });
    const checkLaunch = vi.fn(() => ok(undefined));

    const run = runCurator({ p: r.project.project, batch: batchOf(), checkLaunch },
      { archive, env: () => sourceEnv(r.tmp), limits: NORMAL, ...r.deps });

    expect(codeOf(await run.result)).toBe(code);
    expect(checkLaunch).not.toHaveBeenCalled();
    expect(ran(r, 'dump.json')).toBe(false);
    expect(callLog(r)).toBe('');
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it.each([['signed-in', 'ok'], ['signed-out', 'CURATION_SIGNED_OUT']])(
    'is there for a caller of its own: a %s program gives %s', (status, code) => {
      const r = codexRig({ mode: 'valid', status });

      expect(codeOf(createSignInCheck({ archive, env: () => sourceEnv(r.tmp), ...r.deps })(r.project.project))).toBe(code);
      expect(statusOf(r)?.argv).toEqual(['login', 'status']);
    },
  );

  it('starts nothing for a program that has no status command', () => {
    const r = rig({ mode: 'valid' });

    expect(createSignInCheck({ archive, env: () => sourceEnv(r.tmp) })(r.project.project)).toEqual(ok(undefined));
    expect(ran(r, 'dump.json') || ran(r, 'probe.json')).toBe(false);
  });
});

describe('a tool item of Codex', () => {
  it.each([
    ['of a known type', { mode: 'script', lines: [toolItem('command_execution')], stay: true }],
    ['of an unknown type', { mode: 'script', lines: [toolItem('a_later_tool')], stay: true }],
    ['of an unknown event type', { mode: 'script', lines: [line({ type: 'item.later', item: { type: 'web_search' } })], stay: true }],
    ['in two parts, cut in a character', { mode: 'script', lines: [toolItem('command_execution')], stay: true, cut: 'é' }],
    ['after a good answer', { mode: 'script', lines: [message(EMPTY), toolItem('mcp_tool_call')], stay: true }],
  ])('ends the child while it runs and discards the answer: an item %s', async (_title, config) => {
    const r = codexRig(config);

    const result = await codex(r);

    expect(codeOf(result)).toBe('CURATION_SCHEMA');
    expect(checkNames(result)).toEqual(['answer-tool']);
    expect(alive(codexDump(r).pid)).toBe(false);
    expect(callLog(r)).toContain('"reasons":[{"check":"answer-tool"}]');
  });

  it('discards a complete good run with a tool item and keeps its token counts', () => {
    const stdout = [message(EMPTY), toolItem('file_change'), message(EMPTY), COMPLETED].join('\n');

    const { result, usage } = CODEX_DRAFT.output.read(stdout, 0, { model: 'm', provider: undefined }, 'extract');

    expect(checkNames(result)).toEqual(['answer-tool']);
    expect(usage).toEqual({ inputTokens: 120, outputTokens: 30 });
  });
});

describe('the reader of the Codex output', () => {
  const read = (lines: readonly string[], exit: number | null = 0) =>
    CODEX_DRAFT.output.read(lines.map(text => `${text}\n`).join(''), exit, { model: 'm', provider: undefined }, 'extract');
  const failed = (text: string): string => line({ type: 'turn.failed', error: { message: text } });
  const errorLine = (text: string): string => line({ type: 'error', message: text });
  const answer = (value: unknown): string => JSON.stringify(value);
  /** The words of 0.180.0 for a 401. The part after the status comes from the provider. */
  const REFUSED = 'unexpected status 401 Unauthorized: Invented refusal., url: http://127.0.0.1:9/v1/responses';

  it('takes the answer and counts the cached and the reasoning tokens once', () => {
    const lines = [
      line({ type: 'thread.started', thread_id: 't' }), line({ type: 'turn.started' }),
      line({ type: 'item.completed', item: { type: 'reasoning', text: 'thought' } }),
      line({ type: 'item.completed', item: { type: 'error', message: 'synthetic warning' } }),
      message(EMPTY),
      line({ type: 'turn.completed', usage: {
        input_tokens: 120, cached_input_tokens: 100, output_tokens: 30, reasoning_output_tokens: 10,
      } }),
    ];

    expect(read(lines)).toEqual({ usage: { inputTokens: 120, outputTokens: 30 }, result: { ok: true, value: EMPTY } });
  });

  it.each([
    ['two agent messages: the last one', [message('first'), message(EMPTY), COMPLETED]],
    ['an error line, then success', [errorLine('rate limit, synthetic retry'), message(EMPTY), COMPLETED]],
    ['a line that is not JSON and an unknown event', ['plain words', line({ type: 'later.event' }), message(EMPTY), COMPLETED]],
    ['an update of an agent message after the answer', [
      message(EMPTY), line({ type: 'item.updated', item: { type: 'agent_message', text: 'half' } }), COMPLETED,
    ]],
  ])('takes the answer of %s', (_title, lines) => {
    expect(read(lines).result).toEqual({ ok: true, value: EMPTY });
  });

  it.each([
    ['turn.failed with sign-out words', [message(EMPTY), failed('Not logged in')], 1, 'CURATION_SIGNED_OUT'],
    ['turn.failed with the words of a refused sign-in', [errorLine(REFUSED), failed(REFUSED)], 1, 'CURATION_SIGNED_OUT'],
    ['turn.failed with another status that quotes the refusal', [
      failed(`unexpected status 500 Internal Server Error: ${REFUSED}`),
    ], 1, 'IO_ERROR'],
    ['an answer with the words of a refused sign-in and exit 1', [message(REFUSED), COMPLETED], 1, 'IO_ERROR'],
    ['turn.failed with limit words', [message(EMPTY), failed('You hit your usage limit')], 1, 'CURATION_USAGE_LIMIT'],
    ['turn.failed with other words', [message(EMPTY), failed('synthetic failure')], 1, 'IO_ERROR'],
    ['turn.failed with exit 0', [message(EMPTY), COMPLETED, failed('synthetic failure')], 0, 'IO_ERROR'],
    ['turn.failed after a retry with limit words', [errorLine('rate limit'), failed('synthetic failure')], 1, 'IO_ERROR'],
    ['an error line and exit 1', [errorLine('rate limit reached')], 1, 'CURATION_USAGE_LIMIT'],
    ['plain sign-out words and exit 1', ['Not logged in'], 1, 'CURATION_SIGNED_OUT'],
    ['exit 1 after a good answer', [message(EMPTY), COMPLETED], 1, 'IO_ERROR'],
    ['a stop by a signal after a good answer', [message(EMPTY), COMPLETED], null, 'IO_ERROR'],
    ['no turn.completed', [message('a usage limit note')], 0, 'CURATION_SCHEMA'],
    ['two turn.completed', [message(EMPTY), COMPLETED, COMPLETED], 0, 'CURATION_SCHEMA'],
    ['no agent message', [COMPLETED], 0, 'CURATION_SCHEMA'],
    ['an agent message with no text', [
      line({ type: 'item.completed', item: { type: 'agent_message' } }), COMPLETED,
    ], 0, 'CURATION_SCHEMA'],
  ])('maps %s to one safe code', (_title, lines, exit, code) => {
    expect(codeOf(read(lines, exit).result)).toBe(code);
  });

  it.each([
    ['no output count', { input_tokens: 120 }, { inputTokens: 120, outputTokens: null }],
    ['a wrong input count', { input_tokens: -1, output_tokens: 30 }, { inputTokens: null, outputTokens: 30 }],
    ['no usage', undefined, { inputTokens: null, outputTokens: null }],
  ])('leaves a count unknown with %s', (_title, usage, expected) => {
    expect(read([message(EMPTY), line({ type: 'turn.completed', usage })]).usage).toEqual(expected);
  });

  it('takes out the null of an optional key before the strict check', () => {
    const citations = [CITE];
    const itemId = 'use-real-abc123def456';
    const sent = [
      { kind: 'applied', itemId, citations, reason: null },
      { kind: 'patch', itemId, citations, fields: { title: null, line: 'A new line.', body: null, why: null } },
    ];

    const { result } = read([message(answer({ deltas: sent })), COMPLETED]);

    if (!result.ok) throw new Error(result.error.code);
    const { deltas } = JSON.parse(result.value) as { deltas: unknown[] };
    expect(deltas).toEqual([
      { kind: 'applied', itemId, citations },
      { kind: 'patch', itemId, citations, fields: { line: 'A new line.' } },
    ]);
    expect(deltas.map(delta => codeOf(parseDelta(delta)))).toEqual(['ok', 'ok']);
  });

  it.each([
    ['a needed key', { kind: 'retire', itemId: 'use-real-abc123def456', citations: [CITE], reason: null }, 'CURATION_TEXT'],
    ['a key that no note has', { kind: 'applied', itemId: 'use-real-abc123def456', citations: [CITE], extra: null }, 'CURATION_SCHEMA'],
  ])('keeps the null of %s, so the strict check refuses it', (_title, note, code) => {
    const { result } = read([message(answer({ deltas: [note] })), COMPLETED]);

    if (!result.ok) throw new Error(result.error.code);
    expect(JSON.parse(result.value)).toEqual({ deltas: [note] });
    expect(codeOf(parseDelta(note))).toBe(code);
  });
});

describe('the refund of a signed-out answer', () => {
  const signedOutWith = (usage: unknown): string => line({
    type: 'result', is_error: true, result: 'Please run /login', ...(usage === undefined ? {} : { usage }),
  });

  it.each([
    ['no token count', signedOutWith(undefined), 1],
    ['two counts that are no numbers', signedOutWith({ input_tokens: -1, output_tokens: 'x' }), 1],
    ['both counts', signedOutWith({ input_tokens: 3, output_tokens: 2 }), 0],
    ['two counts of zero', signedOutWith({ input_tokens: 0, output_tokens: 0 }), 1],
    ['one count', signedOutWith({ output_tokens: 2 }), 0],
    ['one count of zero', signedOutWith({ output_tokens: 0 }), 0],
    ['another failure with no count', line({ type: 'result', is_error: true, result: 'synthetic failure' }), 0],
  ])('asks for one refund only for %s, after the line of the call log', async (_title, stdout, times) => {
    const r = rig({ mode: 'valid' });
    const { child, events } = stuckChild();
    const logged: boolean[] = [];
    const refund = vi.fn(() => {
      logged.push(readFileSync(join(r.project.curationDir, NAMES.curatorCallLog), 'utf8').includes('CURATION_SIGNED_OUT'));
    });

    const run = runCurator({ p: r.project.project, batch: batchOf(), checkLaunch: () => ok(undefined), refund },
      { archive, env: () => sourceEnv(r.tmp), limits: NORMAL, spawn: () => child });
    events.emit('spawn');
    (child.stdout as PassThrough).write(stdout);
    events.emit('close', 1);
    await run.result;

    expect(refund).toHaveBeenCalledTimes(times);
    expect(logged).toEqual(Array.from({ length: times }, () => true));
  });

  it('asks for a refund for a turn of Codex that failed with sign-out words', async () => {
    const r = codexRig({ mode: 'script', lines: [line({ type: 'turn.failed', error: { message: 'Not logged in' } })], exit: 1 });
    const refund = vi.fn();

    const run = runCurator({ p: r.project.project, batch: batchOf(), checkLaunch: () => ok(undefined), refund },
      { archive, env: () => sourceEnv(r.tmp), limits: NORMAL, ...r.deps });

    expect(codeOf(await run.result)).toBe('CURATION_SIGNED_OUT');
    expect(refund).toHaveBeenCalledTimes(1);
  });
});

// ---- Pi, from its draft, with the fake `pi` ----

const PI_FIXTURE = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));
/** A full row from the draft. The date is no record of a live test. */
const PI_ROW: Runner = { ...PI_DRAFT, liveTested: '2000-01-01' };
const PI_ASKED = { provider: 'synthetic-provider', model: 'synthetic-model' };

/** A project and a fake `pi`, with a saved model, or with none for `null`. */
function piRig(config: Readonly<Record<string, unknown>>, model: string | null = PI_ASKED.model): CodexRig {
  const r = draftRig(PI_ROW, PI_FIXTURE, config);
  if (model !== null) {
    const access = { archive, stages: noStages, busyMs: 500 };
    fixRunner(r, 'pi');
    expect(setCuratorModel(r.project.project, unwrap(parseCuratorModel(model)), access)).toEqual(ok(true));
  }
  return r;
}

const pi = (r: CodexRig, over: Partial<CuratorDeps> = {}, batch?: PackedBatch): Promise<ShellResult<unknown>> =>
  finish(r, { ...r.deps, provider: PI_ASKED.provider, ...over }, batch);

const piMessage = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  role: 'assistant', content: [{ type: 'text', text: EMPTY }], ...PI_ASKED, stopReason: 'stop',
  usage: { input: 20, output: 30, cacheRead: 100, cacheWrite: 5 }, ...over,
});
const piEnd = (over: Record<string, unknown> = {}): string => line({ type: 'message_end', message: piMessage(over) });
const piRead = (lines: readonly string[], exit: number | null = 0, asked: typeof PI_ASKED = PI_ASKED) =>
  PI_DRAFT.output.read(lines.map(text => `${text}\n`).join(''), exit, asked, 'extract');

describe('the draft of Pi', () => {
  it('is no row of the table, has no default model and no live test', () => {
    expect(runnerOf('pi')).toBeUndefined();
    expect(PI_DRAFT).not.toHaveProperty('liveTested');
    expect(PI_DRAFT).toMatchObject({
      agent: 'pi', program: 'pi', minVersion: '1.12.0', defaultModel: null, answerSchema: null, signIn: { by: 'answer' },
      env: { configDirVariable: 'PI_CODING_AGENT_DIR', switches: { PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' } },
    });
    expect(PI_DRAFT.formOf('1.12.0')).toBe('text');
  });

  it('starts with exactly its arguments, and the pack goes on stdin only', async () => {
    const marker = 'zq-synthetic-event-text';
    const r = piRig({ mode: 'valid' });
    const batch = batchOf(`Never mock the store ${marker}.`);

    expect(await pi(r, {}, batch)).toEqual({ ok: true, value: [] });

    const dump = codexDump(r);
    expect(dump.argv).toEqual([
      '-p', '--mode', 'json', '--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-skills',
      '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-approve', '--offline',
      '--system-prompt', SYSTEM_PROMPT, '--provider', PI_ASKED.provider, '--model', PI_ASKED.model,
    ]);
    expect(dump.stdin).toBe(batch.stdin);
    expect(dump.argv.join('\n')).not.toContain(marker);
    expect(callLog(r)).toContain('"inputTokens":120,"outputTokens":30,"code":"ok"');
  });

  it('gives the child the allow list, its config folder and its switches only', async () => {
    const r = piRig({ mode: 'valid' });
    const config = privateFolder('config-');
    const source = sourceEnv(r.tmp, {
      PI_CODING_AGENT_DIR: config, ANTHROPIC_API_KEY: 'synthetic-key', OPENAI_API_KEY: 'synthetic-key', CODEX_HOME: config,
      CLAUDE_CONFIG_DIR: config, PI_CODING_AGENT_SESSION_DIR: config,
    });

    await pi(r, { env: () => source });

    expect(codexDump(r).env).toEqual({
      PATH: source.PATH, HOME: source.HOME, USER: 'tester', LANG: 'C.UTF-8', TMPDIR: r.tmp, PI_CODING_AGENT_DIR: config,
      [NAMES.internalEnv]: '1', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
    });
  });

  it.each([
    ['no provider', PI_ASKED.model, undefined],
    ['a provider that looks like a flag', PI_ASKED.model, '--api-key'],
    ['no model', null, PI_ASKED.provider],
  ])('makes no model call with %s', async (_title, model, provider) => {
    const r = piRig({ mode: 'valid' }, model);
    const checkLaunch = vi.fn(() => ok(undefined));

    const run = runCurator({ p: r.project.project, batch: batchOf(), checkLaunch }, {
      archive, env: () => sourceEnv(r.tmp), limits: NORMAL, ...r.deps, ...(provider === undefined ? {} : { provider }),
    });

    expect(codeOf(await run.result)).toBe('BAD_INPUT');
    expect(checkLaunch).not.toHaveBeenCalled();
    expect(ran(r, 'dump.json')).toBe(false);
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it.each([
    ['another provider', { provider: 'another' }],
    ['another model', { model: 'another' }],
    ['no provider name', { provider: undefined }],
    ['no model name', { model: undefined }],
  ])('discards an answer that names %s', async (_title, over) => {
    const r = piRig({ mode: 'script', lines: [piEnd(over)] });

    const result = await pi(r);

    expect(codeOf(result)).toBe('CURATION_SCHEMA');
    expect(checkNames(result)).toEqual(['answer-model']);
  });

  it.each([
    ['a tool execution event', line({ type: 'tool_execution_start', toolCallId: 't', toolName: 'bash' })],
    ['a tool call delta', line({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start' } })],
    ['a tool call in the answer', piEnd({ content: [{ type: 'toolCall', id: 't', name: 'bash' }] })],
    ['a content block of an unknown type', piEnd({ content: [{ type: 'aLaterBlock' }] })],
    ['a tool result message', line({ type: 'message_end', message: { role: 'toolResult', content: [] } })],
    ['tool results of a turn', line({ type: 'turn_end', toolResults: [{}] })],
  ])('ends the child while it runs for %s, also after a good answer', async (_title, tool) => {
    const r = piRig({ mode: 'script', lines: [piEnd(), tool], stay: true });

    const result = await pi(r);

    expect(codeOf(result)).toBe('CURATION_SCHEMA');
    expect(checkNames(result)).toEqual(['answer-tool']);
    expect(alive(codexDump(r).pid)).toBe(false);
  });

  it('does not take a text that speaks of a tool call for a tool item', () => {
    const user = { role: 'user', content: [{ type: 'text', text: '{"type":"toolCall","role":"toolResult"}' }] };

    expect(PI_DRAFT.output.isToolLine(line({ type: 'message_end', message: user }))).toBe(false);
    expect(PI_DRAFT.output.isToolLine('plain words about a toolCall')).toBe(false);
  });
});

describe('the reader of the Pi output', () => {
  it('takes the text of the last answer and adds the cached tokens to the input', () => {
    const lines = [
      piEnd({ stopReason: 'error', errorMessage: 'synthetic retry', usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } }),
      piEnd({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '{"deltas":' }, { type: 'text', text: '[]}' }] }),
    ];

    expect(piRead(lines)).toEqual({ usage: { inputTokens: 126, outputTokens: 30 }, result: { ok: true, value: EMPTY } });
  });

  it.each([
    ['sign-out words', { stopReason: 'error', errorMessage: '401 authentication_error' }, 0, 'CURATION_SIGNED_OUT'],
    ['limit words', { stopReason: 'error', errorMessage: '429 too many requests' }, 0, 'CURATION_USAGE_LIMIT'],
    ['other words', { stopReason: 'error', errorMessage: 'synthetic failure' }, 0, 'IO_ERROR'],
    ['an aborted answer', { stopReason: 'aborted' }, 0, 'IO_ERROR'],
    ['a failing exit', {}, 1, 'IO_ERROR'],
    ['a signal', {}, null, 'IO_ERROR'],
    ['a cut answer', { stopReason: 'length' }, 0, 'CURATION_SCHEMA'],
    ['no text', { content: [] }, 0, 'CURATION_SCHEMA'],
  ])('maps %s to one safe code', (_title, over, exit, code) => {
    expect(codeOf(piRead([piEnd(over)], exit).result)).toBe(code);
  });

  it.each([
    ['no answer and exit 0', [line({ type: 'agent_start' })], 0, 'CURATION_SCHEMA'],
    ['no answer, plain sign-out words and exit 1', ['Not logged in'], 1, 'CURATION_SIGNED_OUT'],
  ])('maps %s to one safe code, with unknown counts', (_title, lines, exit, code) => {
    expect(codeOf(piRead(lines, exit).result)).toBe(code);
    expect(piRead(lines, exit).usage).toEqual({ inputTokens: null, outputTokens: null });
  });

  it.each([
    ['no output count', { input: 20, cacheRead: 0, cacheWrite: 0 }, { inputTokens: 20, outputTokens: null }],
    ['a wrong cache count', { input: 20, output: 3, cacheRead: -1, cacheWrite: 0 }, { inputTokens: null, outputTokens: 3 }],
    ['no usage', undefined, { inputTokens: null, outputTokens: null }],
  ])('leaves a count unknown with %s', (_title, usage, expected) => {
    expect(piRead([piEnd({ usage })]).usage).toEqual(expected);
  });
});
