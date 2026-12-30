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
import type { ShellResult } from '../src/core/errors.js';
import {
  INSTALL_RECORD_NAME, MIN_CLAUDE_VERSION, MIN_FORM_VERSION, answerFormOf, encodeInstallRecord, parseInstallRecord, versionAtLeast,
} from '../src/core/install.js';
import { REPLY_SCHEMA } from '../src/core/reply-schema.js';
import { RUNNERS, runnerOf } from '../src/core/runners.js';
import type { Runner } from '../src/core/runners.js';
import { logCurationError } from '../src/shell/errlog.js';
import { git } from '../src/shell/git.js';
import { install } from '../src/shell/install.js';
import type { EnvMap, InstallDeps } from '../src/shell/install.js';
import { archive, noStages } from '../src/shell/ports.js';
import { CURATOR_ARGV, createVersionRunner, runCurator } from '../src/shell/spawn.js';
import type { ChildLike, CuratorDeps, CuratorRun, VersionRunner } from '../src/shell/spawn.js';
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

  it('takes the object of a fixed answer form before the answer text', () => {
    expect(readEnvelope(envelope({ structured_output: { deltas: [] }, result: 'other words' }), 0).result)
      .toEqual({ ok: true, value: '{"deltas":[]}' });
  });

  it('takes the object of a fixed answer form when the envelope has no answer text', () => {
    expect(readEnvelope(envelope({ structured_output: { deltas: [] } }), 0).result).toEqual({ ok: true, value: '{"deltas":[]}' });
  });

  it.each([['an array', []], ['a text', '{"deltas":[]}'], ['a number', 7], ['null', null]])(
    'takes the answer text when the fixed form holds %s', (_title, form) => {
      expect(readEnvelope(envelope({ structured_output: form, result: 'the text' }), 0).result).toEqual({ ok: true, value: 'the text' });
    },
  );

  it('gives an object of a wrong shape to the strict check, not the answer text', () => {
    expect(readEnvelope(envelope({ structured_output: { notes: [] }, result: '{"deltas":[]}' }), 0).result)
      .toEqual({ ok: true, value: '{"notes":[]}' });
  });

  it.each([0, 1])('says that the model gave no answer in the form after its retries, with exit %i', exit => {
    const stdout = envelope({ is_error: true, subtype: 'error_max_structured_output_retries' });

    expect(readEnvelope(stdout, exit).result).toMatchObject({
      ok: false, error: { code: 'CURATION_SCHEMA', refusals: { leftOut: 0, reasons: [{ check: 'answer-retries' }] } },
    });
  });

  it.each([
    ['a refusal stop reason', { stop_reason: 'refusal' }, 0, 'CURATION_REFUSED'],
    ['the max-turns subtype', { subtype: 'error_max_turns' }, 0, 'CURATION_MAX_TURNS'],
    ['the retries subtype', { subtype: 'error_max_structured_output_retries' }, 0, 'CURATION_SCHEMA'],
    ['an error flag', { is_error: true }, 0, 'IO_ERROR'],
    ['an error subtype', { subtype: 'error_during_execution' }, 0, 'IO_ERROR'],
    ['a failing exit', {}, 1, 'IO_ERROR'],
    ['no exit code', {}, null, 'IO_ERROR'],
  ])('never uses the object of an envelope with %s', (_title, over, exit, code) => {
    expect(codeOf(readEnvelope(envelope({ ...over, structured_output: { deltas: [] } }), exit).result)).toBe(code);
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
  it('names the first version that gets a fixed answer form', () => {
    expect(MIN_FORM_VERSION).toBe('2.1.354');
  });

  it.each([
    ['2.1.286', 'text'],
    ['2.1.353', 'text'],
    ['2.1.354', 'structured'],
    ['2.1.358', 'structured'],
    ['2.2.0', 'structured'],
  ])('gives %s the %s way', (version, form) => {
    expect(answerFormOf(version)).toBe(form);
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

describe('both answer ways', () => {
  const note = {
    kind: 'add', citations: [CITE],
    fields: { type: 'lesson', title: 'Use real stores', line: 'Use a real store in tests.', body: 'A mock hides faults.', why: 'A mock passed.' },
  };
  const bad = { kind: 'retire', itemId: 'never-sent-abc123def456', citations: [CITE], reason: 'It is no longer true.' };
  const VERSIONS = [['text', '2.1.353 (Claude Code)'], ['structured', '2.1.354 (Claude Code)']] as const;

  it.each(VERSIONS)('keeps the good note of an answer on the %s way', async (_way, version) => {
    const r = rig({ mode: 'valid', version, reply: JSON.stringify({ deltas: [bad, note] }) });

    expect(await finish(r)).toMatchObject({ ok: true, value: [{ kind: 'add', fields: { title: 'Use real stores' } }] });
  });

  it('reads the object and not the model text on the structured way', async () => {
    const r = rig({ mode: 'valid', version: VERSIONS[1][1], text: 'Done.', reply: JSON.stringify({ deltas: [note] }) });

    expect(await finish(r)).toMatchObject({ ok: true, value: [{ kind: 'add' }] });
  });

  it('refuses an object of a wrong shape with the check of the strict parser', async () => {
    const r = rig({ mode: 'valid', version: VERSIONS[1][1], reply: '{"notes":[]}' });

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

  it('keeps the arguments of the text way for the last version before the answer form', async () => {
    const r = rig({ mode: 'valid', version: '2.1.353 (Claude Code)' });

    await finish(r);

    expect(seen(r).argv).toEqual(CURATOR_ARGV);
  });

  it.each(['2.1.354', '2.1.358', '2.2.0'])('asks %s for a fixed answer form, with three turns and no other change', async version => {
    const r = rig({ mode: 'valid', version: `${version} (Claude Code)` });

    await finish(r);

    const { argv } = seen(r);
    expect(argv.slice(0, -2)).toEqual(CURATOR_ARGV.with(CURATOR_ARGV.indexOf('--max-turns') + 1, '3'));
    expect(argv.at(-2)).toBe('--json-schema');
    expect(JSON.parse(argv.at(-1) ?? '')).toEqual(REPLY_SCHEMA);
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
    ['retries', 'CURATION_SCHEMA'],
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
    const r = rig({ mode: 'stubborn' });

    const result = await finish(r, { limits: { runMs: 700, killMs: 300 } });

    expect(codeOf(result)).toBe('CURATION_TIMEOUT');
    expect(existsSync(join(r.dir, 'term-seen'))).toBe(true);
    expect(alive(seen(r).pid)).toBe(false);
    expect(readdirSync(r.tmp)).toEqual([]);
  });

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

  it.each([
    ['text', '2.1.353 (Claude Code)', CURATOR_ARGV],
    ['structured', '2.1.354 (Claude Code)', [
      ...CURATOR_ARGV.with(CURATOR_ARGV.indexOf('--max-turns') + 1, '3'), '--json-schema', JSON.stringify(REPLY_SCHEMA),
    ]],
  ])('gives exactly the arguments and the environment of the %s form', async (_form, version, argv) => {
    const r = rig({ mode: 'valid', version });
    const config = privateFolder('config-');
    const source = sourceEnv(r.tmp, { CLAUDE_CONFIG_DIR: config, CODEX_HOME: config, ANTHROPIC_API_KEY: 'synthetic-key' });

    await finish(r, { env: () => source, runner: known() });

    expect(seen(r).argv).toEqual(argv);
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
