import { expect, it } from 'vitest';
import { createRedactionRunner } from '../../src/redact/runner.js';

const SIZE = 2 * 1024;
const SAMPLES = 400;
const WARMUP = 50;

// Two limits, chosen by one explicit switch, as in the hook latency test. CI does not set it, so CI asserts only a
// wide hang bound on the p95 and prints p50 and p95 into the job log. The AC-5 target is asserted only in a local run:
// `ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/archive/test/perf/redact-bench.test.ts`.
// A shared CI runner measured a p95 over the target on unchanged code, so CI must not gate on it.
const STRICT = process.env.ARCHIVE_PERF_STRICT === '1';
const HANG_BOUND_MS = 50;
const P95_TARGET_MS = 1;
const P95_LIMIT_MS = STRICT ? P95_TARGET_MS : HANG_BOUND_MS;

function event(index: number): string {
  const log = index % 4 === 0
    ? `Run the Git status command.\nAuthorization: Bearer ${['sample', 'value', index].join('-')}\n`
    : `The tests passed. Check the next file.\n\n${index}\n`;
  return `${log}${'Read the result and update the report.\n'.repeat(SIZE / 20)}`.slice(0, SIZE);
}

it(`redacts a warm 2 KiB event within ${P95_LIMIT_MS} ms at p95`, async () => {
  const runner = createRedactionRunner(new URL('../../dist/redact/worker-entry.js', import.meta.url));
  try {
    const times: number[] = [];
    for (let i = 0; i < WARMUP + SAMPLES; i += 1) {
      const text = event(i);
      const start = performance.now();
      const result = await runner.redact(text, SIZE);
      if (i >= WARMUP) times.push(performance.now() - start);
      expect(result).toMatchObject({ ok: true, value: { redactions: i % 4 === 0 ? 1 : 0 } });
      if (!result.ok) return expect.unreachable();
      if (i % 4 === 0) expect(result.value.text).toContain('[REDACTED:auth-header]');
      else expect(result.value.text).toBe(text);
    }
    times.sort((left, right) => left - right);
    const p50 = times[Math.ceil(SAMPLES * 0.5) - 1] ?? Number.POSITIVE_INFINITY;
    const p95 = times[Math.ceil(SAMPLES * 0.95) - 1] ?? Number.POSITIVE_INFINITY;
    const limit = STRICT ? `p95 limit ${P95_LIMIT_MS} ms` : `p95 limit ${P95_LIMIT_MS} ms, hang bound`;
    console.info(`Redaction of 2 KiB (${SAMPLES} samples): p50=${p50.toFixed(3)} ms, p95=${p95.toFixed(3)} ms (${limit})`);
    expect(p95).toBeLessThanOrEqual(P95_LIMIT_MS);
  } finally {
    runner.close();
  }
});
