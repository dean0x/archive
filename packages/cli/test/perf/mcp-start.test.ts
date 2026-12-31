import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { arch, homedir, platform, release } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { coverAllAgents } from '../../../archive/src/agents/decision.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../../../archive/src/mcp/server.js';
import { scanAllHeaders } from '../../../archive/src/store/headers.js';
import { activeBin } from '../../../../tests/helpers/active-bin.js';
import { activeTable, initialized, listTools, servedProject } from '../../../../tests/helpers/agent-server.js';
import { unwrap } from '../../../../tests/helpers/archive-project.js';
import { meterUrl, readMeters, recordWorkersUrl, waitFor, workersEndedWithin } from '../../../../tests/helpers/built-bin.js';
import { thread, writeLargeRollout } from '../../../../tests/helpers/codex-rollout.js';
import { installFakeAgents } from '../../../../tests/helpers/fake-agent.js';
import { initialize, line } from '../../../../tests/helpers/mcp-wire.js';

// The servers run a copy of the built bin with Codex active: run `npm run build` first.
// ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/cli/test/perf/mcp-start.test.ts
const STRICT = process.env['ARCHIVE_PERF_STRICT'] === '1';
const SERVERS = 10;
const SESSIONS = 20;
const SESSION_BYTES = 30 * 1024;
const HANDSHAKE_LIMIT_MS = 2_000;
/** A worker that finds the flag of a late server waits up to 60 s for the next full scan. */
const WORKERS_LIMIT_MS = 90_000;
/** A server is killed after this time, so a stalled one fails the test and never hangs the run. */
const KILL_AFTER_MS = 150_000;

const folders: string[] = [];
afterEach(async () => {
  await workersEndedWithin(WORKERS_LIMIT_MS);
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
}, WORKERS_LIMIT_MS + 30_000);

interface Handshake {
  /** From the start of the process to the reply that lists the tools. */
  readonly ms: number;
  readonly replies: readonly unknown[];
}

interface Server {
  readonly handshake: Promise<Handshake>;
  /** End the input, and give the exit code and all of stderr. */
  end(): Promise<{ readonly code: number | null; readonly stderr: string }>;
}

function startServer(entry: string, cwd: string, env: NodeJS.ProcessEnv): Server {
  const flags = ['--disable-warning=ExperimentalWarning', '--import', recordWorkersUrl(), '--import', meterUrl];
  const start = performance.now();
  const child = spawn(process.execPath, [...flags, entry, 'mcp', '--agent', 'codex'], {
    shell: false, stdio: ['pipe', 'pipe', 'pipe'], cwd, env, timeout: KILL_AFTER_MS, killSignal: 'SIGKILL',
  });
  let output = '';
  let stderr = '';
  const closed = new Promise<number | null>(resolve => {
    child.once('error', () => resolve(null));
    child.once('close', code => resolve(code));
  });
  const handshake = new Promise<Handshake>(resolve => {
    child.stdout.setEncoding('utf8').on('data', (piece: string) => {
      output += piece;
      const lines = output.split('\n').slice(0, -1);
      if (lines.length >= 2) resolve({ ms: performance.now() - start, replies: lines.map(one => JSON.parse(one) as unknown) });
    });
    void closed.then(() => resolve({ ms: Number.POSITIVE_INFINITY, replies: [] }));
  });
  child.stderr.setEncoding('utf8').on('data', (piece: string) => { stderr += piece; });
  // A server that ends early closes its input. The exit code says so.
  child.stdin.on('error', () => undefined);
  child.stdin.write([initialize(SUPPORTED_PROTOCOL_VERSIONS[0]), initialized, listTools(3)].map(line).join(''));
  return {
    handshake,
    async end() {
      child.stdin.end();
      return { code: await closed, stderr };
    },
  };
}

it(`gives ${SERVERS} servers that start at once a handshake each and one full scan`, async () => {
  const served = servedProject();
  const fakes = installFakeAgents(['codex']);
  const copy = mkdtempSync(join(homedir(), 'active-bin-'));
  const meters = mkdtempSync(join(homedir(), 'meter-'));
  folders.push(served.root, served.home, fakes.dir, copy, meters);
  unwrap(coverAllAgents(served.p, { table: activeTable() }));
  for (let n = 1; n <= SESSIONS; n += 1) {
    writeLargeRollout(join(served.home, '.codex'), thread(n), { cwd: served.root }, SESSION_BYTES);
  }
  const entry = activeBin(copy, 'codex');
  const env = { HOME: served.home, PATH: `${fakes.dir}:/usr/bin:/bin` };
  const scans = (): number => readMeters(meters).reduce((total, meter) => total + meter.passes, 0);

  const start = performance.now();
  const servers = Array.from({ length: SERVERS }, (_, n) =>
    startServer(entry, served.root, { ...env, WORKER_METER_FILE: join(meters, `server-${n}`) }));
  const handshakes = await Promise.all(servers.map(server => server.handshake));
  const storedSessions = (): number => unwrap(scanAllHeaders(served.p)).length;
  const scanned = await waitFor(() => storedSessions() === SESSIONS, WORKERS_LIMIT_MS);
  const scannedMs = performance.now() - start;
  await workersEndedWithin(WORKERS_LIMIT_MS);
  const idleMs = performance.now() - start;
  const passes = scans();
  // A server that ends raises the wake flag once more. The worker of that flag waits for the next full scan.
  const ends = await Promise.all(servers.map(server => server.end()));
  await workersEndedWithin(WORKERS_LIMIT_MS);
  const lastMs = performance.now() - start;

  const all = readMeters(meters);
  const ofServers = all.filter(meter => meter.command === 'mcp');
  const rss = ofServers.map(meter => meter.maxRssKb / 1024).toSorted((a, b) => a - b);
  const times = handshakes.map(one => one.ms).toSorted((a, b) => a - b);
  process.stdout.write(
    `MCP start, ${SERVERS} servers at once: handshake median=${(times[SERVERS / 2 - 1] ?? 0).toFixed(0)} ms, ` +
    `max=${(times.at(-1) ?? 0).toFixed(0)} ms, memory of one server median=${(rss[SERVERS / 2 - 1] ?? 0).toFixed(0)} MB, ` +
    `max=${(rss.at(-1) ?? 0).toFixed(0)} MB, full scans at the start=${passes}, ` +
    `sessions stored after ${(scannedMs / 1000).toFixed(1)} s, workers idle after ${(idleMs / 1000).toFixed(1)} s, ` +
    `after the end of the servers: full scans=${scans()} in all, last worker ended after ${(lastMs / 1000).toFixed(1)} s, ` +
    `${all.length - ofServers.length} workers in all, ${STRICT ? 'strict' : 'no time limit'}, ` +
    `${platform()} ${release()} ${arch()}, node ${process.version}\n`,
  );

  for (const one of handshakes) {
    expect.soft(one.replies).toMatchObject([
      { id: 1, result: { protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0] } },
      { id: 3, result: { tools: [{ name: 'search' }, { name: 'show' }] } },
    ]);
  }
  expect.soft(ends).toEqual(Array.from({ length: SERVERS }, () => ({ code: 0, stderr: '' })));
  expect.soft(scanned, 'all sessions stored').toBe(true);
  expect.soft(passes, 'full scans at the start').toBe(1);
  expect.soft(ofServers, 'measured servers').toHaveLength(SERVERS);
  if (STRICT) expect.soft(times.at(-1), 'slowest handshake in ms').toBeLessThanOrEqual(HANDSHAKE_LIMIT_MS);
}, KILL_AFTER_MS + 2 * WORKERS_LIMIT_MS);
