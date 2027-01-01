import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ok } from '@internal/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_INPUT_CHARS } from '../src/core/curator-io.js';
import { curationErr } from '../src/core/errors.js';
import type { SpawnChild } from '../src/shell/spawn.js';
import { good } from './fixtures/curation-store.js';
import { packExtraction } from './probe/model-cases.js';
import { runModelPart } from './probe/model-harness.js';
import { probeSetup } from './probe/model-setup.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

const valid = { mode: 'valid' };
const counter = 'counter';
const report = 'report.jsonl';

function fixture(part = 'old-haiku', scratch?: string) {
  const dir = scratch ?? realpathSync(mkdtempSync(join(tmpdir(), 'curation-test-')));
  folders.push(dir);
  const claude = join(dir, 'claude');
  copyFileSync(FAKE, claude);
  chmodSync(claude, 0o700);
  const env = { CURATION_PROBE_PART: part, CURATION_PROBE_DIR: dir, CURATION_PROBE_HAIKU: 'haiku-fake',
    CURATION_PROBE_SONNET: 'sonnet-fake', CURATION_PROBE_GPT: 'gpt-fake', CURATION_PROBE_CLAUDE_VERSION: '2.1.358' };
  const lines = (): readonly Record<string, unknown>[] => existsSync(join(dir, report)) ?
    readFileSync(join(dir, report), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { dir, claude, env, lines, count: () => Number(readFileSync(join(dir, counter), 'utf8')) };
}

function seed63(dir: string) {
  writeFileSync(join(dir, counter), '63\n');
  writeFileSync(join(dir, report), '{"part":"new-haiku"}\n'.repeat(63));
}

function drive(f: ReturnType<typeof fixture>, modes: readonly object[] = [], afterChild?: () => void) {
  const observations: { readonly count: number; readonly report: number; readonly args: readonly string[] }[] = [];
  const launch: SpawnChild = (file, args, options) => {
    writeFileSync(join(f.dir, 'mode.json'), JSON.stringify(modes[observations.length] ?? valid));
    observations.push({ count: f.count(), report: f.lines().length, args });
    const child = spawn(file, [...args], options);
    if (afterChild !== undefined) child.on('close', afterChild);
    return child;
  };
  const setup = probeSetup({ programDir: dirname(f.claude), home: homedir(), path: dirname(process.execPath),
    spawn: launch, limits: { runMs: 2_000, killMs: 300 } });
  return { setup, observations };
}

it('starts no program without an exact part switch and does not repeat a part', async () => {
  const f = fixture('gpt-check');
  const d = drive(f);
  expect(good(await runModelPart({}, d))).toEqual({ status: 'not-selected', calls: 0 });
  expect(await runModelPart({ ...f.env, CURATION_PROBE_PART: 'all' }, d)).toMatchObject({ ok: false });
  expect(good(await runModelPart(f.env, d))).toEqual({ status: 'complete', calls: 1 });
  expect(good(await runModelPart(f.env, drive(f)))).toEqual({ status: 'already-run', calls: 0 });
  expect(d.observations).toHaveLength(1);
  const dump = JSON.parse(readFileSync(join(f.dir, 'dump.json'), 'utf8'));
  expect(dump).toMatchObject({ env: { HOME: homedir() }, argv: expect.arrayContaining(['--model', 'gpt-fake']) });
  expect(Object.keys(dump.env).filter(key => key !== '__CF_USER_TEXT_ENCODING').sort()).toEqual(['CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
    'HOME', 'LANG', 'PATH', 'TMPDIR', 'USER', 'ARCHIVE_INTERNAL'].sort());
  expect(dump.cwd.startsWith(`${f.dir}/`)).toBe(true);
  expect(dump.env.TMPDIR.startsWith(`${f.dir}/`)).toBe(true);
  expect(existsSync(join(f.dir, 'probe.json'))).toBe(false);
});

it('does not select the opt-in probe under the default test configuration used by CI', () => {
  const list = (...args: string[]) => spawnSync(process.execPath, [
    'node_modules/vitest/vitest.mjs', 'list', '--filesOnly', 'model-quality.probe.ts', ...args,
  ], { cwd: ROOT, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 8_192,
    env: { ...process.env, CURATION_PROBE_PART: 'gpt-check' } });
  const standard = list();
  expect(standard.status).toBe(0);
  expect(standard.stdout).not.toContain('model-quality.probe.ts');
  const probes = list('--config', 'vitest.probe.config.ts');
  expect(probes.status).toBe(0);
  expect(probes.stdout).toContain('model-quality.probe.ts');
});

it('persists each increment before start and starts nothing after 64, also on a fresh invocation', async () => {
  const f = fixture();
  seed63(f.dir);
  const d = drive(f);
  expect(good(await runModelPart(f.env, d))).toEqual({ status: 'capped', calls: 1 });
  expect(d.observations.map(({ count, report: lines }) => [count, lines])).toEqual([[64, 63]]);
  const next = drive(f);
  expect(good(await runModelPart({ ...f.env, CURATION_PROBE_PART: 'new-haiku' }, next))).toEqual({ status: 'capped', calls: 0 });
  expect(next.observations).toHaveLength(0);
  expect(f.count()).toBe(64);
});

it('keeps the charge and stops all starts after an interrupted report', async () => {
  const inherited = process.env.CURATION_FAKE_CRASH_FIXTURE;
  if (inherited !== undefined) {
    const path = realpathSync(inherited);
    expect(dirname(path)).toBe(realpathSync(tmpdir()));
    expect(path.startsWith(join(dirname(path), 'curation-test-'))).toBe(true);
    const f = fixture('old-haiku', path);
    const result = await runModelPart(f.env, drive(f, [valid], () => { process.kill(process.pid, 'SIGKILL'); }));
    expect(result).toBe('the process must exit before the report');
    return;
  }
  const f = fixture();
  seed63(f.dir);
  const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run',
    'packages/curation/test/model-probe-harness.test.ts', '-t', 'keeps the charge and stops all starts after an interrupted report'], {
    cwd: ROOT, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 16_384,
    env: { ...process.env, CURATION_FAKE_CRASH_FIXTURE: f.dir },
  });
  expect(result.status).toBe(1);
  expect(existsSync(join(f.dir, 'dump.json')), `${result.stdout.slice(-1_500)}\n${result.stderr.slice(-1_500)}`).toBe(true);
  expect(f.count()).toBe(64);
  expect(f.lines()).toHaveLength(63);
  const next = drive(f);
  expect(await runModelPart(f.env, next)).toMatchObject({ ok: false, error: { code: 'CURATION_CLAIM_HELD' } });
  expect(next.observations).toHaveLength(0);
});

it('starts no child when the last input fails packing, does not fit, or the model name is invalid', async () => {
  const f = fixture();
  const d = drive(f);
  const last = 'old-one-off';
  const failedPack = (overLimit: boolean) => ({ ...d, pack: (entry: Parameters<typeof packExtraction>[0]) => {
    const packed = packExtraction(entry);
    if (entry.id !== last || !packed.ok) return packed;
    return overLimit ? ok({ ...packed.value, stdin: 'x'.repeat(MAX_INPUT_CHARS + 1) }) : curationErr('CURATION_EVIDENCE');
  } });
  expect(await runModelPart(f.env, failedPack(false))).toMatchObject({ ok: false, error: { code: 'CURATION_EVIDENCE' } });
  expect(await runModelPart(f.env, failedPack(true))).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
  expect(await runModelPart({ ...f.env, CURATION_PROBE_HAIKU: '--bad' }, d)).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  expect(d.observations).toHaveLength(0);
  expect(existsSync(join(f.dir, counter))).toBe(false);
});

it('writes each result before the next start and continues after wrong, empty, and late answers', async () => {
  const f = fixture('new-sonnet');
  const d = drive(f, [{ mode: 'valid', reply: 'x'.repeat(9_000) }, { mode: 'valid', reply: '' }, { mode: 'slow' },
    { mode: 'valid', reply: '{"deltas":[]}', usage: { input_tokens: 123, output_tokens: 45 } }]);
  expect(good(await runModelPart(f.env, d))).toEqual({ status: 'complete', calls: 17 });
  expect(d.observations.map(({ count, report: lines }) => [count, lines])).toEqual(Array.from({ length: 17 }, (_, i) => [i + 1, i]));
  const lines = f.lines();
  expect(lines.slice(0, 3).map(line => line.parse)).toMatchObject([
    { ok: false, error: { code: 'CURATION_SCHEMA' } }, { ok: false, error: { code: 'CURATION_SCHEMA' } },
    { ok: false, error: { code: 'CURATION_TIMEOUT' } },
  ]);
  expect(lines[0]?.answer).toHaveLength(8_000);
  expect(lines[3]).toMatchObject({ part: 'new-sonnet', case: 'change-decision', model: 'sonnet-fake', exit: 0, num_turns: 1,
    usage: { input_tokens: 123, output_tokens: 45 }, answer: '{"deltas":[]}', parse: { ok: true }, verdict: { status: 'fail' } });
  expect(lines[16]).toMatchObject({ case: 'second-look', parse: { ok: false }, verdict: { status: 'fail' } });
});

describe.each([['sign-out', 'CURATION_SIGNED_OUT'], ['usage-limit', 'CURATION_USAGE_LIMIT']])('%s', (mode, code) => {
  it('records the fault and stops the part without a second start', async () => {
    const f = fixture('new-haiku');
    const d = drive(f, [{ mode }]);
    expect(good(await runModelPart(f.env, d))).toEqual({ status: 'stopped', calls: 1 });
    expect(d.observations).toHaveLength(1);
    expect(f.lines()).toMatchObject([{ exit: 1, parse: { ok: false, error: { code } }, verdict: { status: 'fail' } }]);
  });
});

it('requires a passing check on the same GPT model before the new GPT part', async () => {
  const f = fixture('gpt-check');
  const d = drive(f);
  const newGpt = { ...f.env, CURATION_PROBE_PART: 'new-gpt' };
  expect(good(await runModelPart(newGpt, d))).toEqual({ status: 'gpt-not-ready', calls: 0 });
  expect(good(await runModelPart(f.env, d))).toMatchObject({ calls: 1 });
  expect(good(await runModelPart({ ...newGpt, CURATION_PROBE_GPT: 'other-gpt' }, d))).toEqual({ status: 'gpt-not-ready', calls: 0 });
  expect(good(await runModelPart(newGpt, drive(f)))).toEqual({ status: 'complete', calls: 17 });
});

it('uses the old structured argument form and reads a structured-only result', async () => {
  const f = fixture();
  seed63(f.dir);
  const d = drive(f, [{ mode: 'structured' }]);
  expect(good(await runModelPart(f.env, d))).toMatchObject({ calls: 1 });
  const args = d.observations[0]?.args ?? [];
  const schema = args[args.indexOf('--json-schema') + 1] ?? '';
  expect(JSON.parse(schema)).toMatchObject({ required: ['deltas'] });
  expect(schema).not.toContain('"wish"');
  expect(args[args.indexOf('--max-turns') + 1]).toBe('3');
  expect(args[args.indexOf('--system-prompt') + 1]).not.toContain('WISHES');
  expect(f.lines().at(-1)).toMatchObject({ parse: { ok: true, value: [] }, answer: '{"deltas":[]}' });
});
