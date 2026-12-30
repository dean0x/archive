import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unwrap, initializedRoot } from '../../../../tests/helpers/archive-project.js';
import type { WorkerMeter } from '../../../../tests/helpers/worker-meter.js';
import { SESSION } from '../../../../tests/helpers/capture-batch.js';
import { assistantEntry, jsonl, resultEntry, text, toolUse, userEntry } from '../../../../tests/helpers/transcript.js';
import { queue, sourceFolderFor } from '../../../../tests/helpers/worker-fixture.js';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { workerEnv } from '../../src/capture/spawn.js';
import { checkActiveProject } from '../../src/project.js';
import { findHeader } from '../../src/store/headers.js';

// The child runs the built bin: run `npm run build` first. It is the command that a hook starts.
const bin = fileURLToPath(new URL('../../../cli/dist/bin.js', import.meta.url));
const meterPreload = fileURLToPath(new URL('../../../../tests/helpers/worker-meter.ts', import.meta.url));

// The meter file sits in the isolated test home, outside the project folder.
const meterFile = join(homedir(), 'worker-meter.json');

const SESSION_BYTES = 100 * 1024 * 1024;
const TIME_LIMIT_MS = 120_000;
const RSS_LIMIT_BYTES = 300 * 1024 * 1024;
const HOLD_LIMIT_MS = 2_000;
/** The child is killed after this time, so a stalled worker fails the test and never hangs the run. */
const KILL_AFTER_MS = 180_000;
const EVENTS_PER_CYCLE = 4;
const CHUNK_BYTES = 4 * 1024 * 1024;

const PROSE = 'Read the result and update the report. Check the next file and run the tests again. ';
const LOG = 'PASS packages/archive/test/writer.test.ts (31 tests) 412 ms\n';

const prose = (size: number, cycle: number): string => `${cycle} ${PROSE.repeat(Math.ceil(size / PROSE.length))}`.slice(0, size);

/** One prompt, one answer, one tool use and one tool result. The result is the bulk of the bytes, as in a real session. */
function cycle(cwd: string, index: number): string {
  const id = `toolu_${index}`;
  const secret = ['sample', 'value', index].join('-');
  const log = `Authorization: Bearer ${secret}\n${LOG.repeat(Math.ceil(28_000 / LOG.length))}`;
  const n = EVENTS_PER_CYCLE * index;
  return jsonl([
    userEntry(n + 1, prose(1_000, index), {}, cwd),
    assistantEntry(n + 2, [text(prose(3_000, index))], {}, cwd),
    assistantEntry(n + 3, [toolUse(id, 'Bash', { command: `npm test -- ${index}` })], {}, cwd),
    resultEntry(n + 4, id, log, cwd),
  ]);
}

/** Write cycles up to `SESSION_BYTES`, one chunk at a time, so the test holds no more than one chunk. Returns the cycles. */
function writeLargeSession(path: string, cwd: string): number {
  const fd = openSync(path, 'w', 0o644);
  let written = 0;
  let cycles = 0;
  try {
    while (written < SESSION_BYTES) {
      let chunk = '';
      while (chunk.length < CHUNK_BYTES && written + chunk.length < SESSION_BYTES) {
        chunk += cycle(cwd, cycles);
        cycles += 1;
      }
      written += writeSync(fd, chunk);
    }
  } finally {
    closeSync(fd);
  }
  return cycles;
}

interface ChildEnd {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly elapsedMs: number;
}

function runWorker(p: ProjectRef): Promise<ChildEnd> {
  const start = performance.now();
  const env = { ...workerEnv(process.env, p.root, 'hook'), WORKER_METER_FILE: meterFile };
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', meterPreload, bin, NAMES.captureWorkerCommand],
    { shell: false, stdio: 'ignore', cwd: homedir(), env, timeout: KILL_AFTER_MS, killSignal: 'SIGKILL' },
  );
  return new Promise(resolve => {
    child.once('error', () => resolve({ code: null, signal: null, elapsedMs: performance.now() - start }));
    child.once('close', (code, signal) => resolve({ code, signal, elapsedMs: performance.now() - start }));
  });
}

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(meterFile, { force: true });
});

it('captures a 100 MB session within 120 s, 300 MB of memory and a 2 s lock hold per batch', async () => {
  const cycles = writeLargeSession(join(sourceFolderFor(p.root), `${SESSION}${NAMES.jsonlSuffix}`), p.root);
  queue(p, 'Stop', SESSION);

  const end = await runWorker(p);
  const meter = JSON.parse(readFileSync(meterFile, 'utf8')) as WorkerMeter;
  const maxRssBytes = meter.maxRssKb * 1024;
  const maxHoldMs = Math.max(...meter.holdsMs);
  console.info(
    `Large session (${cycles * EVENTS_PER_CYCLE} events): time=${(end.elapsedMs / 1000).toFixed(1)} s, ` +
    `peak RSS=${(maxRssBytes / 1024 / 1024).toFixed(0)} MB, lock holds=${meter.holdsMs.length}, ` +
    `longest hold=${maxHoldMs.toFixed(0)} ms`,
  );

  expect(end).toMatchObject({ code: 0, signal: null });
  // Every entry is stored: the worker did not stop at a limit or drop the tail.
  expect(unwrap(findHeader(p, SESSION))).toMatchObject({ event_count: cycles * EVENTS_PER_CYCLE });
  expect(end.elapsedMs).toBeLessThanOrEqual(TIME_LIMIT_MS);
  expect(maxRssBytes).toBeLessThanOrEqual(RSS_LIMIT_BYTES);
  // The batches are separate holds. A hold ends at its rollback, so a run with one hold would show no batching.
  expect(meter.holdsMs.length).toBeGreaterThan(cycles * EVENTS_PER_CYCLE / 1_000);
  expect(maxHoldMs).toBeLessThanOrEqual(HOLD_LIMIT_MS);
}, KILL_AFTER_MS + 60_000);
