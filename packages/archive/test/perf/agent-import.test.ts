import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { arch, homedir, platform, release } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { activeBin } from '../../../../tests/helpers/active-bin.js';
import { activeTable } from '../../../../tests/helpers/agent-server.js';
import { installedRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { meterUrl, readMeters, recordWorkersUrl, workersEndedWithin } from '../../../../tests/helpers/built-bin.js';
import { packRollout, rolloutLine, thread, writeLargeRollout } from '../../../../tests/helpers/codex-rollout.js';
import type { LargeRollout } from '../../../../tests/helpers/codex-rollout.js';
import { coverAllAgents } from '../../src/agents/decision.js';
import { MAX_PLAIN_BYTES } from '../../src/agents/lines.js';
import { workerEnv } from '../../src/capture/spawn.js';
import { checkActiveProject } from '../../src/project.js';
import { scanAllHeaders } from '../../src/store/headers.js';

// The runs use a copy of the built bin with Codex active: run `npm run build` first.
// ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/archive/test/perf/agent-import.test.ts
// The strict run needs 20 GB of free disk space in the temp folder.
const STRICT = process.env['ARCHIVE_PERF_STRICT'] === '1';
const MB = 1024 * 1024;

const IMPORT_SESSIONS = STRICT ? 1_000 : 20;
const IMPORT_BYTES = STRICT ? 300 * MB : 6 * MB;
const LARGE_BYTES = STRICT ? 1024 * MB : 10 * MB;
/** A session of 100 MB is the more usual large one. */
const LARGE_SIZES = STRICT ? [100 * MB, LARGE_BYTES] : [LARGE_BYTES];
/** The least events of the large session of a strict run. */
const LARGE_EVENTS = 500_000;
/** The strict run reads a `.zst` session just below the most plain bytes that the reader takes, and one that it refuses. */
const PACKED_SIZES = STRICT ? [250 * MB, LARGE_BYTES] : [LARGE_BYTES];

const RATE_LEAST_MB_S = 5;
const RSS_LIMIT_MB = 300;
const HOLD_LIMIT_MS = 2_000;
const UNCHANGED_READ_LIMIT_BYTES = MB;
const UNCHANGED_LIMIT_MS = 1_000;
const PROMPT_LIMIT_MS = 1_000;
/** A read of a file that starts it a second time reads at least twice its bytes. */
const ONE_PASS_FACTOR = 1.5;
const DISK_NEEDED_BYTES = 20 * 1024 * MB;
/** A worker is killed after this time, so a stalled one fails the test and never hangs the run. */
const KILL_AFTER_MS = STRICT ? 30 * 60_000 : 120_000;
const TEST_TIMEOUT_MS = 4 * KILL_AFTER_MS;

let copy: string;
let entry: string;
let p: ProjectRef;
let codexHome: string;
let meters: string[] = [];

beforeAll(() => {
  copy = mkdtempSync(join(homedir(), 'active-bin-'));
  entry = activeBin(copy, 'codex');
});
afterAll(() => rmSync(copy, { recursive: true, force: true }));

beforeEach(() => {
  p = unwrap(checkActiveProject(installedRoot(true)));
  unwrap(coverAllAgents(p, { table: activeTable() }));
  codexHome = realpathSync(mkdtempSync(join(homedir(), 'codex-home-')));
});
afterEach(async () => {
  await workersEndedWithin(KILL_AFTER_MS);
  for (const folder of [p.root, codexHome, ...meters.splice(0)]) rmSync(folder, { recursive: true, force: true });
}, KILL_AFTER_MS + 60_000);

interface Run {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly elapsedMs: number;
  readonly workers: number;
  /** The highest peak of one worker. */
  readonly rssMb: number;
  readonly holds: number;
  readonly holdMs: number;
  readonly readBytes: number;
  readonly sourceBytes: number;
  readonly passes: number;
}

/** Run a capture worker, and wait for each worker that it starts. */
async function work(): Promise<Run> {
  const folder = mkdtempSync(join(homedir(), 'meter-'));
  meters.push(folder);
  const env = {
    ...workerEnv({ HOME: homedir(), PATH: '/usr/bin:/bin', CODEX_HOME: codexHome }, p.root, 'tool', activeTable()),
    WORKER_METER_FILE: join(folder, 'worker'),
    WORKER_METER_SOURCE: codexHome,
  };
  const flags = ['--disable-warning=ExperimentalWarning', '--import', recordWorkersUrl(), '--import', meterUrl];
  const start = performance.now();
  const child = spawn(process.execPath, [...flags, entry, NAMES.captureWorkerCommand], {
    shell: false, stdio: 'ignore', cwd: homedir(), env, timeout: KILL_AFTER_MS, killSignal: 'SIGKILL',
  });
  const end = await new Promise<Pick<Run, 'code' | 'signal'>>(resolve => {
    child.once('error', () => resolve({ code: null, signal: null }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  await workersEndedWithin(KILL_AFTER_MS);
  const elapsedMs = performance.now() - start;
  const all = readMeters(folder);
  const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
  const holds = all.flatMap(meter => meter.holdsMs);
  return {
    ...end, elapsedMs, workers: all.length,
    rssMb: Math.max(0, ...all.map(meter => meter.maxRssKb)) / 1024,
    holds: holds.length,
    holdMs: holds.reduce((most, hold) => Math.max(most, hold), 0),
    readBytes: sum(all.map(meter => meter.readBytes)),
    sourceBytes: sum(all.map(meter => meter.sourceBytes)),
    passes: sum(all.map(meter => meter.passes)),
  };
}

const stored = (): { readonly sessions: number; readonly events: number } => {
  const headers = unwrap(scanAllHeaders(p));
  return { sessions: headers.length, events: headers.reduce((total, header) => total + header.event_count, 0) };
};

const mb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;

/** One line for each measured run, also when a limit fails. */
function report(what: string, run: Run, values: string): void {
  process.stdout.write(
    `Agent import, ${what}: ${values}, time=${(run.elapsedMs / 1000).toFixed(2)} s, peak RSS=${run.rssMb.toFixed(0)} MB, ` +
    `lock holds=${run.holds}, longest hold=${run.holdMs.toFixed(0)} ms, read of sources=${mb(run.sourceBytes)}, ` +
    `all reads=${mb(run.readBytes)}, workers=${run.workers}, ${STRICT ? 'strict' : 'small sizes'}, ` +
    `${platform()} ${release()} ${arch()}, node ${process.version}\n`,
  );
}

/** A limit of time, memory or work: only a strict run asserts it. */
function strictly(value: number, most: number, what: string): void {
  if (STRICT) expect.soft(value, what).toBeLessThanOrEqual(most);
}

const ended = (run: Run): void => expect.soft(run, 'end of the worker').toMatchObject({ code: 0, signal: null });

/** Make the next worker run a full scan, as if the last one was long ago. */
function forgetPass(): void {
  const path = join(p.storeDir, NAMES.archiveDir, NAMES.agentsCache);
  const cache = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...cache, stamp: '2000-01-01T00:00:00.000Z' }), { mode: 0o600 });
}

function needDisk(): void {
  if (!STRICT) return;
  const disk = statfsSync(homedir());
  const free = disk.bavail * disk.bsize;
  if (free < DISK_NEEDED_BYTES) {
    throw new Error(`The strict run needs 20 GB of free disk space in the temp folder; ${mb(free)} are free.`);
  }
}

const large = (atLeast: number, home = codexHome): LargeRollout =>
  writeLargeRollout(home, thread(1), { cwd: p.root }, atLeast);

it(`imports ${IMPORT_SESSIONS} Codex sessions of ${IMPORT_BYTES / MB} MB in all`, async () => {
  let bytes = 0;
  let events = 0;
  for (let n = 1; n <= IMPORT_SESSIONS; n += 1) {
    const made = writeLargeRollout(codexHome, thread(n), { cwd: p.root }, IMPORT_BYTES / IMPORT_SESSIONS);
    bytes += made.bytes;
    events += made.events;
  }

  const run = await work();
  const rate = bytes / MB / (run.elapsedMs / 1000);
  report('first import', run, `sessions=${IMPORT_SESSIONS}, size=${mb(bytes)}, events=${events}, rate=${rate.toFixed(1)} MB/s`);

  ended(run);
  expect.soft(stored()).toEqual({ sessions: IMPORT_SESSIONS, events });
  if (STRICT) expect.soft(rate, 'MB each second').toBeGreaterThanOrEqual(RATE_LEAST_MB_S);
  strictly(run.rssMb, RSS_LIMIT_MB, 'peak memory in MB');
  strictly(run.holdMs, HOLD_LIMIT_MS, 'longest lock hold in ms');
}, TEST_TIMEOUT_MS);

it.each(LARGE_SIZES.map(size => [size / MB, size] as const))(
'reads a Codex session of %i MB once, then none of it, then one new prompt', async (_megabytes, size) => {
  needDisk();
  try {
    const made = large(size);
    if (STRICT && size === LARGE_BYTES) expect(made.events).toBeGreaterThanOrEqual(LARGE_EVENTS);

    const first = await work();
    report('large session, first read', first, `size=${mb(made.bytes)}, events=${made.events}, stored=${stored().events}`);
    ended(first);
    expect.soft(stored()).toEqual({ sessions: 1, events: made.events });
    // A meter that counts nothing would pass every upper limit of the bytes.
    expect.soft(first.sourceBytes, 'the meter counts the file').toBeGreaterThanOrEqual(made.bytes);
    expect.soft(first.sourceBytes, 'no second start of the file').toBeLessThan(ONE_PASS_FACTOR * made.bytes);
    strictly(first.rssMb, RSS_LIMIT_MB, 'peak memory in MB of the first read');

    forgetPass();
    const unchanged = await work();
    report('large session, no change', unchanged, `full scans=${unchanged.passes}`);
    ended(unchanged);
    expect.soft(unchanged.passes, 'full scans').toBe(1);
    expect.soft(unchanged.sourceBytes, 'bytes read of the session').toBeLessThanOrEqual(UNCHANGED_READ_LIMIT_BYTES);
    strictly(unchanged.elapsedMs, UNCHANGED_LIMIT_MS, 'time in ms with no change');

    appendFileSync(made.path, rolloutLine('2026-12-29T09:00:01.000Z', 'event_msg', {
      type: 'user_message', message: 'One new request with no id of its own.',
    }));
    forgetPass();
    const prompt = await work();
    report('large session, one new prompt', prompt, `stored=${stored().events}`);
    ended(prompt);
    expect.soft(stored().events).toBe(made.events + 1);
    strictly(prompt.elapsedMs, PROMPT_LIMIT_MS, 'time in ms of one new prompt');
  } finally {
    // The folder holds the large file, also one that was written in part only.
    rmSync(codexHome, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);

it.each(PACKED_SIZES.map(size => [size > MAX_PLAIN_BYTES ? 'refuses' : 'reads', size / MB, size] as const))(
  '%s a Codex session of %i MB in its .zst form in one pass', async (_verb, _megabytes, size) => {
    needDisk();
    const aside = realpathSync(mkdtempSync(join(homedir(), 'plain-rollout-')));
    try {
      const made = large(size, aside);
      const packed = `${join(codexHome, made.path.slice(aside.length))}.zst`;
      await packRollout(made.path, packed);
      rmSync(made.path);
      const packedBytes = statSync(packed).size;

      const run = await work();
      report('.zst session, first read', run,
        `plain=${mb(made.bytes)}, packed=${mb(packedBytes)}, events=${made.events}, stored=${stored().events}, ` +
        `passes over the file=${(run.sourceBytes / packedBytes).toFixed(1)}`);
      ended(run);
      expect.soft(stored().events, 'stored events').toBe(size > MAX_PLAIN_BYTES ? 0 : made.events);
      // A file that is refused is not read to its end.
      if (size <= MAX_PLAIN_BYTES) {
        expect.soft(run.sourceBytes, 'the meter counts the file').toBeGreaterThanOrEqual(packedBytes);
      }
      strictly(run.sourceBytes / packedBytes, ONE_PASS_FACTOR, 'passes over the file');
      strictly(run.rssMb, RSS_LIMIT_MB, 'peak memory in MB');
    } finally {
      // The two folders hold the plain file and the `.zst` form.
      for (const folder of [aside, codexHome]) rmSync(folder, { recursive: true, force: true });
    }
  }, TEST_TIMEOUT_MS,
);
