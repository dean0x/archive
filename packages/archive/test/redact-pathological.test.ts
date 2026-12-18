import { Buffer } from 'node:buffer';
import { expect, it } from 'vitest';
import { CUSTOM_PATHOLOGICAL_INPUTS, pathologicalInput } from '../../../tests/helpers/pathological.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { compileGitleaksRule, GITLEAKS_RULES } from '../src/redact/rules.js';
import { createRedactionRunner, REDACTION_DEADLINE_MS, REDACTION_DROP } from '../src/redact/runner.js';
import { scanSecrets } from '../src/redact/scan.js';

// A non-drop reply proves the runner met its deadline. Allow for wall-clock overhead here.
const RUNNER_WALL_MS = REDACTION_DEADLINE_MS + 200;
const SIZE = 64 * 1024;
// A slow pattern is slow on every run. A busy CI runner can stall one run. So a case meets its budget when one of a few
// runs does, and a run stops the series as soon as it meets the budget.
const ATTEMPTS = 3;
const workerEntry = new URL('../dist/redact/worker-entry.js', import.meta.url);
const cases = GITLEAKS_RULES.map(rule => [rule.id, rule] as const);

/** Run the check up to ATTEMPTS times and give the fastest wall time. Each run makes all its own checks. */
async function fastestMs(budget: number, check: () => Promise<void> | void): Promise<number> {
  let fastest = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < ATTEMPTS && fastest >= budget; attempt += 1) {
    const start = performance.now();
    await check();
    fastest = Math.min(fastest, performance.now() - start);
  }
  return fastest;
}

it.each(cases)('%s stays in its budget on a 64 KiB incomplete sample', async (_id, rule) => {
  const text = pathologicalInput(rule);
  expect(Buffer.byteLength(text)).toBe(SIZE);
  expect(rule.keywords.some(word => text.toLowerCase().includes(word))).toBe(true);
  const budget = rule.target === 'text' && rule.disposition === 'runner-only' ? RUNNER_WALL_MS : REDACTION_DEADLINE_MS;
  const elapsed = await fastestMs(budget, async () => {
    if (rule.target === 'path') {
      // Path rules require file context and do not run in the text scanner.
      const pattern = unwrap(compileGitleaksRule(rule));
      expect(pattern.exec(text)).toBeNull();
    } else if (rule.disposition === 'runner-only') {
      const runner = createRedactionRunner(workerEntry);
      try {
        expect(unwrap(await runner.redact(text, SIZE)).text).not.toBe(REDACTION_DROP.text);
      } finally {
        runner.close();
      }
    } else {
      expect(scanSecrets(text).ok).toBe(true);
    }
  });
  expect(elapsed).toBeLessThan(budget);
});

it.each(Object.entries(CUSTOM_PATHOLOGICAL_INPUTS))('%s scans 64 KiB in its budget', async (_id, text) => {
  expect(Buffer.byteLength(text)).toBe(SIZE);
  const elapsed = await fastestMs(REDACTION_DEADLINE_MS, () => {
    expect(scanSecrets(text).ok).toBe(true);
  });
  expect(elapsed).toBeLessThan(REDACTION_DEADLINE_MS);
});
