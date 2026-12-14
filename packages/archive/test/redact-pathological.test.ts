import { Buffer } from 'node:buffer';
import { expect, it } from 'vitest';
import { CUSTOM_PATHOLOGICAL_INPUTS, pathologicalInput } from '../../../tests/helpers/pathological.js';
import { GITLEAKS_RULES } from '../src/redact/rules.js';
import { createRedactionRunner, REDACTION_DEADLINE_MS, REDACTION_DROP } from '../src/redact/runner.js';
import { scanSecrets } from '../src/redact/scan.js';

const BUDGET_MS = REDACTION_DEADLINE_MS + 200;
const SIZE = 64 * 1024;
const workerEntry = new URL('../dist/redact/worker-entry.js', import.meta.url);
const cases = GITLEAKS_RULES.map(rule => [rule.id, rule] as const);

it.each(cases)('%s stays in its budget on a 64 KiB incomplete sample', async (id, rule) => {
  const text = pathologicalInput(rule);
  expect(Buffer.byteLength(text)).toBe(SIZE);
  expect(rule.keywords.some(word => text.toLowerCase().includes(word))).toBe(true);
  const start = performance.now();
  if (rule.target === 'text' && rule.disposition === 'runner-only') {
    const runner = createRedactionRunner(workerEntry);
    try {
      const result = await runner.redact(text, SIZE);
      expect(result.ok).toBe(true);
      if (result.ok && result.value.text === REDACTION_DROP.text) expect(result.value).toEqual(REDACTION_DROP);
    } finally {
      runner.close();
    }
  } else {
    const result = scanSecrets(text);
    expect(result.ok).toBe(true);
    if (rule.target === 'path' && result.ok) expect(result.value.some(hit => hit.ruleId === id)).toBe(false);
  }
  expect(performance.now() - start).toBeLessThan(BUDGET_MS);
});

it.each(Object.entries(CUSTOM_PATHOLOGICAL_INPUTS))('%s scans 64 KiB in its budget', (_id, text) => {
  expect(Buffer.byteLength(text)).toBe(SIZE);
  const start = performance.now();
  expect(scanSecrets(text).ok).toBe(true);
  expect(performance.now() - start).toBeLessThan(BUDGET_MS);
});
