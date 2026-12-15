import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { RULE_ACCOUNTING } from '../src/redact/rule-accounting.js';
import { compileGitleaksRule, GITLEAKS_RULES, PATH_GITLEAKS_RULES, selectSecretSpan } from '../src/redact/rules.js';
import { createRedactionRunner, REDACTION_DEADLINE_MS } from '../src/redact/runner.js';
import { RULE_SAMPLES } from './fixtures/rule-samples.js';

const drop = { ok: true, value: { text: '[DROPPED:redaction-error]', redactions: 0, truncated: false } };
const entry = new URL('../dist/redact/worker-entry.js', import.meta.url);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixtureWorker(): string {
  const dir = mkdtempSync(join(tmpdir(), 'archive-redact-worker-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'worker.mjs');
  writeFileSync(path, `
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', ([id, { text }]) => {
      if (text.startsWith('wait')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
      if (text === 'throw') throw new Error(text);
      if (text === 'exit') process.exit(0);
      if (text === 'invalid') return parentPort.postMessage(text);
      parentPort.postMessage([id, { text: 'ready', redactions: 0, truncated: false }]);
    });
  `);
  return path;
}

it.each(['wait', 'throw', 'exit', 'invalid'])('drops a worker failure (%s) and serves the next item', async mode => {
  const runner = createRedactionRunner(fixtureWorker());
  cleanups.push(runner.close);
  const text = mode === 'wait' ? mode.padEnd(64 * 1024, 'x') : mode;
  const start = performance.now();
  expect(await runner.redact(text, 64 * 1024)).toEqual(drop);
  const elapsed = performance.now() - start;
  expect(elapsed).toBeLessThan(REDACTION_DEADLINE_MS + 200);
  if (mode === 'wait') expect(elapsed).toBeGreaterThan(REDACTION_DEADLINE_MS - 10);
  expect(await runner.redact('next', 64)).toEqual({ ok: true, value: { text: 'ready', redactions: 0, truncated: false } });
});

it('drops excess work immediately and resolves all admitted items when closed', async () => {
  const runner = createRedactionRunner(fixtureWorker());
  cleanups.push(runner.close);
  const requests = Array.from({ length: 8 }, () => runner.redact('wait', 64));
  expect(await runner.redact('next', 64)).toEqual(drop);
  runner.close();
  expect(await Promise.all(requests)).toEqual(Array(8).fill(drop));
});

it('fails closed after its worker restart budget', async () => {
  const runner = createRedactionRunner(fixtureWorker());
  cleanups.push(runner.close);
  for (let i = 0; i < 4; i += 1) expect(await runner.redact('exit', 64)).toEqual(drop);
  expect(await runner.redact('next', 64)).toEqual(drop);
});

it('removes every pinned text sample in the full runner', async () => {
  const runner = createRedactionRunner(entry);
  cleanups.push(runner.close);
  const failures: string[] = [];
  for (const { id, target, disposition } of GITLEAKS_RULES) {
    if (target !== 'text') continue;
    const sample = RULE_SAMPLES[id];
    if (sample === undefined) return expect.unreachable();
    const result = await runner.redact(sample.text, 8_000);
    const stored = result?.ok === true ? result.value.text : undefined;
    const [start, end] = sample.span;
    const expected = `${sample.text.slice(0, start)}[REDACTED:${id}]${sample.text.slice(end)}`;
    if (disposition === 'runner-only') {
      if (stored !== expected) failures.push(id);
    } else if (!stored?.includes('[REDACTED:') || stored.includes(sample.text.slice(start, end))) {
      failures.push(id);
    }
  }
  expect(failures).toEqual([]);
});

it('matches the runner-only PKCS#12 path sample with the compiled path rule', () => {
  const id = 'pkcs12-file';
  const rule = PATH_GITLEAKS_RULES.find(candidate => candidate.id === id);
  const sample = RULE_SAMPLES[id];
  expect(RULE_ACCOUNTING.get(id)).toBe('runner-only');
  if (rule === undefined || sample === undefined) return expect.unreachable();
  const start = performance.now();
  const match = unwrap(compileGitleaksRule(rule)).exec(sample.text);
  if (match === null) return expect.unreachable();
  expect(unwrap(selectSecretSpan(match, rule.secretGroup))).toEqual(sample.span);
  expect(performance.now() - start).toBeLessThan(REDACTION_DEADLINE_MS);
});

it('does not apply a file-context rule to text', async () => {
  const runner = createRedactionRunner(entry);
  cleanups.push(runner.close);
  const file = 'test.p12';
  expect(await runner.redact(file, 100)).toEqual({ ok: true, value: { text: file, redactions: 0, truncated: false } });
});
