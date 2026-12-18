import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { writeFixtureWorker } from '../../../tests/helpers/redact-fixture-worker.js';
import { RULE_ACCOUNTING } from '../src/redact/rule-accounting.js';
import { compileGitleaksRule, GITLEAKS_RULES, PATH_GITLEAKS_RULES, selectSecretSpan } from '../src/redact/rules.js';
import { createRedactionRunner, REDACTION_DEADLINE_MS } from '../src/redact/runner.js';
import type { ThreadRunner } from '../src/redact/runner.js';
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
  return writeFixtureWorker(dir);
}

it.each(['wait', 'throw', 'exit', 'invalid'])('drops a worker failure (%s) and serves the next item', async mode => {
  const worker = fixtureWorker();
  const text = mode === 'wait' ? mode.padEnd(64 * 1024, 'x') : mode;
  const budgetMs = REDACTION_DEADLINE_MS + 200;
  const elapsed = await bestOf(budgetMs, async () => {
    const runner = createRedactionRunner(worker);
    cleanups.push(runner.close);
    const start = performance.now();
    expect(await runner.redact(text, 64 * 1024)).toEqual(drop);
    const wallMs = performance.now() - start;
    if (mode === 'wait') expect(wallMs).toBeGreaterThan(REDACTION_DEADLINE_MS - 10);
    const next = await runner.redact('next', 64);
    // A DROP means the replacement thread missed its deadline. Do not count that attempt.
    if (next.ok && next.value.text === drop.value.text) {
      expect(next).toEqual(drop);
      return false;
    }
    expect(next).toEqual({ ok: true, value: { text: 'ready', redactions: 0, truncated: false } });
    return wallMs;
  });
  expect(elapsed, 'no run met the budget and served the next item').toBeLessThan(budgetMs);
});

it('drops excess work immediately and resolves all admitted items when closed', async () => {
  const runner = createRedactionRunner(fixtureWorker());
  cleanups.push(runner.close);
  const requests = Array.from({ length: 8 }, () => runner.redact('wait', 64));
  expect(await runner.redact('next', 64)).toEqual(drop);
  runner.close();
  expect(await Promise.all(requests)).toEqual(Array(8).fill(drop));
});

it('gives an error, not the marker, for an item that no thread tried after its worker start budget', async () => {
  const runner = createRedactionRunner(fixtureWorker());
  cleanups.push(runner.close);
  for (let i = 0; i < 4; i += 1) expect(await runner.redact('exit', 64)).toEqual(drop);
  const next = await runner.redact('next', 64);
  expect(next.ok ? 'ok' : next.error.code).toBe('IO_ERROR');
});

async function warmRunner(worker: string | URL, text: string): Promise<ThreadRunner> {
  let warm: ThreadRunner | undefined;
  // Require a reply within the product deadline, with no extra limit on wall time.
  await bestOf(Number.POSITIVE_INFINITY, async () => {
    const runner = createRedactionRunner(worker);
    cleanups.push(runner.close);
    expect(runner.spent()).toBe(false);
    const result = await runner.redact('next', 64);
    if (result.ok && result.value.text === drop.value.text) {
      expect(result).toEqual(drop);
      return false;
    }
    expect(result).toEqual({ ok: true, value: { text, redactions: 0, truncated: false } });
    warm = runner;
    return true;
  });
  return warm ?? expect.unreachable('no thread met its startup deadline');
}

it('is spent once a thread failed, and not before', async () => {
  const runner = await warmRunner(fixtureWorker(), 'ready');
  expect(runner.spent()).toBe(false);
  await runner.redact('exit', 64);
  expect(runner.spent()).toBe(true);
});

it('removes every pinned text sample in the full runner', async () => {
  const runner = await warmRunner(entry, 'next');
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
  const runner = await warmRunner(entry, 'next');
  const file = 'test.p12';
  expect(await runner.redact(file, 100)).toEqual({ ok: true, value: { text: file, redactions: 0, truncated: false } });
});
