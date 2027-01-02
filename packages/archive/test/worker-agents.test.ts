import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err, ok, parseAgentKey } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HISTORY_FILE } from '../../../tests/helpers/agent-aider.js';
import { CLINE_SESSION, clinePrompt, writeCline } from '../../../tests/helpers/agent-cline.js';
import { DATABASE_FORMS, inventedDatabase } from '../../../tests/helpers/agent-databases.js';
import { servedProject } from '../../../tests/helpers/agent-server.js';
import { CLAUDE_ONLY, fixedTable } from '../../../tests/helpers/agent-table.js';
import { call, converse, initialize, line } from '../../../tests/helpers/mcp-wire.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { initializedRoot, installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { AGENT_FORMS, inventedAgent, nativeIdOf } from '../../../tests/helpers/invented-agents.js';
import type { InventedAgent } from '../../../tests/helpers/invented-agents.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { rolloutLine, thread, writeRollout } from '../../../tests/helpers/codex-rollout.js';
import type { Rollout } from '../../../tests/helpers/codex-rollout.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { settle } from '../../../tests/helpers/foreign-writer.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { uuid } from '../../../tests/helpers/transcript.js';
import {
  errorCodes, queue, queueNames, runWorker, testSourceRoot, turn, workerEnv, writeSession,
} from '../../../tests/helpers/worker-fixture.js';
import { readCache, writeCache } from '../src/agents/cache.js';
import { coverAllAgents } from '../src/agents/decision.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_READERS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import * as scanModule from '../src/agents/scan.js';
import { raiseWake, wakeRaised } from '../src/agents/wake.js';
import { knownSessions } from '../src/capture/catchup.js';
import { writeConsentMark } from '../src/capture/consent.js';
import { workerEnv as spawnedEnv } from '../src/capture/spawn.js';
import type { SpawnFunction } from '../src/capture/spawn.js';
import type { WorkerOptions } from '../src/capture/worker.js';
import { archivePath, storePath } from '../src/guards.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { redactText } from '../src/redact/engine.js';
import { REDACTION_DROP } from '../src/redact/runner.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { findHeader } from '../src/store/headers.js';
import { appendHeld } from '../src/store/held.js';
import { AGENTS_CACHE_PATH, AGENTS_PATH } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState } from '../src/store/state.js';
import { readTombstones } from '../src/store/tombstones.js';
import { runGit } from '../../../tests/helpers/git.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
import type { FakeAgents } from '../../../tests/helpers/fake-agent.js';
import * as pidModule from '../src/capture/pid.js';
import * as entriesModule from '../src/install/agent-entries.js';
import { install, uninstall } from '../src/install/install.js';
import * as machineModule from '../src/install/machine-file.js';
import { listProject, readMachineFile } from '../src/install/machine-file.js';
import * as textModule from '../src/install/text-insert.js';
import { AGENT_TABLE } from '../src/agents/table.js';
import { forgetSessions } from '../src/forget.js';
import { runAgentMcpServer } from '../src/lookup.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../src/mcp/server.js';
import { search, show } from '../src/recall/engine.js';

const CODEX = unwrap(parseAgentKey('codex'));
const codex = AGENT_READERS.find(reader => reader.agent === 'codex') as AgentReader;
const TABLE = fixedTable('codex');
const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const BEFORE = '2026-12-28T09:00:00.000Z';
const AFTER = '2026-12-29T13:00:00.000Z';
const ENTRY = '/invented/bin/archive.js';

let p: ProjectRef;
let codexHome: string;
let clock: number;
let sleeps: number;
/** Runs at each sleep of the worker, after the clock moved. */
let during: () => void;

function newProject(): void {
  p = unwrap(checkActiveProject(installedRoot(true)));
  runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
}

beforeEach(() => {
  newProject();
  testSourceRoot();
  codexHome = realpathSync(mkdtempSync(join(homedir(), 'codex-home-')));
  clock = NOW;
  sleeps = 0;
  during = () => undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(p.root, { recursive: true, force: true });
  rmSync(codexHome, { recursive: true, force: true });
});

const sid = (n: number): SessionId => uuid(2_000 + n) as SessionId;
const idOf = (n: number): SessionId => unwrap(sessionIdFor('reader', CODEX, thread(n)));
const stored = (...numbers: readonly number[]): boolean[] => numbers.map(n => findHeader(p, idOf(n)).ok);
const mine = (n: number, spec: Rollout = {}): string => writeRollout(codexHome, thread(n), { cwd: p.root, at: AFTER, ...spec });
const say = (path: string, message: string): void =>
  writeFileSync(path, rolloutLine(AFTER, 'event_msg', { type: 'user_message', message }), { flag: 'a' });
const env = (reason = 'hook'): NodeJS.ProcessEnv => ({ ...workerEnv(p), [NAMES.startReasonEnv]: reason, CODEX_HOME: codexHome });
const sleep = (ms: number): Promise<void> => {
  clock += ms;
  sleeps += 1;
  during();
  return Promise.resolve();
};
const options = (over: Partial<WorkerOptions> = {}): WorkerOptions =>
  ({ table: TABLE, now: () => clock, sleep, pid: { clock: () => clock }, ...over });
const worked = (over: Partial<WorkerOptions> = {}, environment = env()) => runWorker(p, options(over), environment);
const run = async (over: Partial<WorkerOptions> = {}, environment = env()) => unwrap(await worked(over, environment));
const file = (path: string): string => storePath(p, path);
const pidFile = (): string => join(p.root, archivePath(NAMES.workerPid));
const flagged = (): boolean => unwrap(wakeRaised(p));
const stamp = (): string | null => unwrap(readCache(p)).stamp;
const setStamp = (at: number): void => {
  unwrap(writeCache(p, { sessions: new Map(), folders: [], stamp: new Date(at).toISOString(), listed: new Set() }));
};
/** A store that `init` set up: each session of the agents joins. */
const init = (): void => {
  unwrap(repairAtStart(p));
  unwrap(coverAllAgents(p, { table: TABLE, clock: () => NOW }));
};
/** Count the full scans, which check new sessions and move the stamp. */
function scans() {
  const spy = vi.spyOn(scanModule, 'scanAgents');
  return { full: () => spy.mock.calls.filter(([, given]) => given.knownOnly !== true).length, all: () => spy.mock.calls.length };
}
/** Codex, with a step before each read of a session. */
const reading = (step: (id: string) => void): readonly AgentReader[] => [{
  ...codex, source: (session, key) => {
    step(session.id);
    return codex.source(session, key);
  },
}];
/** A new session of Claude Code and its queue item. */
function claude(n: number): SessionId {
  writeSession(p.root, sid(n), turn(p.root, n));
  queue(p, 'Stop', sid(n));
  return sid(n);
}
function spawned() {
  const calls: { args: readonly string[]; env: NodeJS.ProcessEnv; pid: boolean }[] = [];
  const spawn: SpawnFunction = (_command, args, spawnOptions) => {
    calls.push({ args, env: spawnOptions.env ?? {}, pid: existsSync(pidFile()) });
    return { on: () => undefined, unref: () => undefined } as unknown as ReturnType<SpawnFunction>;
  };
  return { calls, spawn };
}

describe('the decision file', () => {
  it('is written by the first worker, which stores a new session and skips an older one', async () => {
    mine(1);
    mine(2, { at: BEFORE });

    await run();

    expect(JSON.parse(readFileSync(file(AGENTS_PATH), 'utf8')).agents.codex)
      .toEqual({ since: new Date(NOW).toISOString(), scope: 'from-update' });
    expect(stored(1, 2)).toEqual([true, false]);
  });

  it.each(['server', 'tool', 'unknown word'])('is not written by a worker that %s started', async reason => {
    mine(1);

    await run({}, env(reason));

    expect([existsSync(file(AGENTS_PATH)), stored(1)]).toEqual([false, [false]]);
  });

  it('that is damaged is logged, and Claude Code is captured', async () => {
    unwrap(repairAtStart(p));
    writeFileSync(file(AGENTS_PATH), '{', { mode: 0o600 });
    mine(1);
    const id = claude(1);

    const report = await run();

    expect([report.done, findHeader(p, id).ok, stored(1)]).toEqual([1, true, [false]]);
    expect(errorCodes(p)).toContain('UNTRUSTED_FILE');
  });

  it('is left as it is by a later worker', async () => {
    await run();
    const bytes = readFileSync(file(AGENTS_PATH), 'utf8');
    clock += 3_600_000;

    await run();

    expect([readFileSync(file(AGENTS_PATH), 'utf8') === bytes, errorCodes(p)]).toEqual([true, []]);
  });

  it('takes a bad home variable as it is, and never reads the default place', async () => {
    const usual = join(homedir(), '.codex');
    writeRollout(usual, thread(1), { cwd: p.root, at: AFTER });
    init();
    try {
      await run({}, { ...env(), CODEX_HOME: '' });

      expect(stored(1)).toEqual([false]);
    } finally {
      rmSync(usual, { recursive: true, force: true });
    }
  });

});

describe('the order of a round', () => {
  it('captures the queue of Claude Code before it reads a session of another agent', async () => {
    init();
    mine(1);
    const id = claude(1);
    const seen: boolean[] = [];

    await run({ readers: reading(() => seen.push(findHeader(p, id).ok)) });

    expect([seen, stored(1)]).toEqual([[true], [true]]);
  });

  it('leaves the sessions of other agents out of the catch-up', async () => {
    init();
    mine(1);
    const id = claude(1);

    await run();

    expect(stored(1)).toEqual([true]);
    expect(unwrap(knownSessions(p)).map(session => session.id)).toEqual([id]);
  });

  it('ends a scan round between two sessions for a queue item, which is captured first', async () => {
    init();
    for (const n of [1, 2]) mine(n);
    const seen: boolean[] = [];
    let id: SessionId | undefined;

    const report = await run({
      readers: reading(() => {
        if (id === undefined) id = claude(1);
        else seen.push(findHeader(p, id).ok);
      }),
    });

    expect([seen, stored(1, 2), report.rounds, sleeps]).toEqual([[true], [true, true], 2, 0]);
  });
});

describe('the time of a scan', () => {
  it('runs a full scan at most one time in 60 seconds', async () => {
    init();
    const count = scans();

    await run();
    clock += 59_000;
    await run();
    expect(count.full()).toBe(1);
    clock += 2_000;
    await run();

    expect([count.full(), sleeps]).toEqual([2, 0]);
  });

  it('counts a stamp in the future as due', async () => {
    init();
    setStamp(NOW + 3_600_000);
    mine(1);

    await run();

    expect([stored(1), sleeps]).toEqual([[true], 0]);
  });

  it('goes on with a scan that has more, with no wait', async () => {
    init();
    for (const n of [1, 2, 3]) mine(n);
    const count = scans();

    const report = await run({ scanLimits: { files: 1 } });

    expect([stored(1, 2, 3), report.rounds, count.full(), sleeps]).toEqual([[true, true, true], 3, 3, 0]);
  });
});

describe('a watch start', () => {
  it.each([
    ['watch', 2, [true, true], 60_000],
    ['server', 1, [true, false], 0],
  ] as const)('with reason %s scans the expected number of times, then ends', async (reason, full, saved, delay) => {
    init();
    mine(1);
    const count = scans();
    during = () => { if (sleeps === 1) mine(2); };

    const report = await run({}, env(reason));

    expect([report.rounds, count.full(), stored(1, 2), clock - NOW, flagged()]).toEqual([full, full, saved, delay, false]);
  });

  it('raises no flag until the full scan is complete', async () => {
    init();
    mine(1);
    mine(2);
    const flags: boolean[] = [];

    await run({ scanLimits: { files: 1 }, between: step => {
      if (step === 'before-pid-release') flags.push(flagged());
    } }, env('watch'));

    expect(flags).toEqual([false, true, false]);
  });

  it('raises no flag after a failed full scan', async () => {
    init();
    vi.spyOn(scanModule, 'scanAgents').mockResolvedValue(err('IO_ERROR'));

    const report = await run({}, env('watch'));

    expect([report.rounds, flagged(), sleeps, errorCodes(p)]).toEqual([1, false, 0, ['IO_ERROR']]);
  });
});

describe('a busy session', () => {
  const busyReader = (busy: () => boolean): AgentReader => ({
    ...codex,
    source: (session, key) => busy() ? err('LOCK_BUSY') : codex.source(session, key),
  });

  it.each(['server', 'watch'])('stores the session after one extra scan with reason %s', async reason => {
    init();
    mine(1);
    let busy = true;
    during = () => { busy = false; };
    const count = scans();
    const { calls, spawn } = spawned();

    const report = await run({ readers: [busyReader(() => busy)], entry: ENTRY, spawn }, env(reason));

    expect([report.rounds, count.full(), stored(1), clock - NOW, flagged(), calls.length])
      .toEqual([2, 2, [true], 60_000, false, 0]);
  });

  it.each(['server', 'watch'])('ends after one extra scan if the session stays busy with reason %s', async reason => {
    init();
    mine(1);
    const count = scans();
    const { calls, spawn } = spawned();

    const report = await run({ readers: [busyReader(() => true)], entry: ENTRY, spawn }, env(reason));

    expect([report.rounds, count.full(), stored(1), clock - NOW, flagged(), calls.length])
      .toEqual([2, 2, [false], 60_000, false, 0]);
  });

  it('tries the session in a full scan after both earlier reads found it busy', async () => {
    init();
    const path = mine(1);
    const attempts: number[] = [];
    const reader = busyReader(() => {
      attempts.push(clock - NOW);
      return clock === NOW;
    });
    const count = scans();

    const report = await run({ readers: [reader], between: step => {
      if (step === 'before-pid-release' && attempts.length === 1) say(path, 'An invented later request.');
    } }, env('server'));

    expect([attempts, report.rounds, count.full(), count.all(), stored(1), flagged()])
      .toEqual([[0, 0, 60_000], 2, 2, 3, [true], false]);
  });

  it('stores a session whose start was busy in the first full scan', async () => {
    init();
    mine(1);
    const reader: AgentReader = { ...codex, head: (session, key) => clock === NOW ? err('LOCK_BUSY') : codex.head(session, key) };
    const count = scans();

    const report = await run({ readers: [reader] }, env('server'));

    expect([report.rounds, count.full(), clock - NOW, stored(1), flagged()]).toEqual([2, 2, 60_000, [true], false]);
  });

  it('stores a busy start from the first round even if the next round does not list it', async () => {
    init();
    mine(1);
    mine(2);
    let firstRound = true;
    const reader: AgentReader = {
      ...codex,
      head: (session, key) => session.id === thread(1) && clock === NOW ? err('LOCK_BUSY') : codex.head(session, key),
      list: (at, limits, key) => {
        const listed = codex.list(at, limits, key);
        if (!listed.ok) return listed;
        const sessions = listed.value.sessions.filter(session => firstRound || clock !== NOW || session.id !== thread(1));
        return ok({ ...listed.value, sessions: sessions.toSorted((a, b) => a.id.localeCompare(b.id)) });
      },
    };
    const count = scans();

    await run({ readers: [reader], scanLimits: { checks: 1 }, between: step => {
      if (step === 'after-pid-release') firstRound = false;
    } }, env('server'));

    expect([count.full(), stored(1, 2), clock - NOW, flagged()]).toEqual([3, [true, true], 60_000, false]);
  });

  it.each(['watch', 'server'])('carries one extra scan across two successors of a %s start', async reason => {
    init();
    mine(1, { at: '2026-12-29T14:00:00.000Z' });
    mine(2);
    let hideBusy = false;
    const reader: AgentReader = {
      ...codex,
      source: (session, key) => reason === 'server' && session.id === thread(1) && clock === NOW
        ? err('LOCK_BUSY') : codex.source(session, key),
      head: (session, key) => session.id === thread(3) ? err('LOCK_BUSY') : codex.head(session, key),
      list: (at, limits, key) => {
        const listed = codex.list(at, limits, key);
        if (!listed.ok || !hideBusy) return listed;
        return ok({ ...listed.value, sessions: listed.value.sessions.filter(session => session.id !== thread(1)) });
      },
    };
    const { calls, spawn } = spawned();
    const over = { readers: [reader], entry: ENTRY, spawn, maxRounds: 1, scanLimits: { files: 1 } };
    const count = scans();
    during = () => { if (sleeps === 1) mine(3); };

    await run(over, env(reason));
    expect([calls.length, flagged()]).toEqual([1, false]);
    hideBusy = reason === 'server';
    await run(over, calls[0]?.env);
    expect([calls.map(call => call.env[NAMES.startReasonEnv]), flagged()]).toEqual([['server', 'server'], true]);
    hideBusy = false;
    await run(over, calls[1]?.env);

    expect([count.full(), calls.length, clock - NOW, stored(1, 2, 3), flagged()])
      .toEqual([3, 2, 60_000, [true, true, false], false]);
  });

  it('does not start another successor for the same busy session', async () => {
    init();
    mine(1);
    const count = scans();
    const { calls, spawn } = spawned();
    const over = { readers: [busyReader(() => true)], entry: ENTRY, spawn, maxRounds: 1 };

    await run(over, env('server'));
    expect(calls.map(call => call.env[NAMES.startReasonEnv])).toEqual(['server']);
    await run(over, calls[0]?.env);

    expect([calls.length, count.full(), clock - NOW, flagged()]).toEqual([1, 2, 60_000, false]);
  });
});

describe('a failed session list', () => {
  it('stores an OpenCode 2 session when its database opens after the first full scan', async () => {
    const table = fixedTable('opencode');
    unwrap(repairAtStart(p));
    unwrap(coverAllAgents(p, { table, clock: () => NOW }));
    const db = inventedDatabase('opencode-2', codexHome);
    const native = db.add('ses_1', { folder: p.root, at: AFTER });
    const id = unwrap(sessionIdFor('reader', db.agent, native));
    db.prompt('ses_1', 'An invented request.');
    const writer = new DatabaseSync(db.file);
    let closed = false;
    const release = () => {
      if (closed) return;
      writer.close();
      closed = true;
      settle(db.file);
    };
    during = release;
    const count = scans();
    const { calls, spawn } = spawned();

    try {
      writer.exec('PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE invented_lock (id)');
      const report = await run({ table, entry: ENTRY, spawn }, { ...env('server'), ...db.env });

      const log = readFileSync(join(p.root, archivePath(NAMES.errorLog)), 'utf8').split('\n');
      expect(log).toContain('{"code":"LOCK_BUSY"}');
      expect([report.rounds, count.full(), findHeader(p, id).ok, clock - NOW, flagged(), calls.length])
        .toEqual([2, 2, true, 60_000, false, 0]);
    } finally {
      release();
    }
  });

  it.each([
    ['LOCK_BUSY', 2, 60_000],
    ['BAD_INPUT', 1, 0],
  ] as const)('ends after %s with the expected number of full scans', async (code, full, delay) => {
    init();
    const readers: readonly AgentReader[] = [{ ...codex, list: () => err(code) }];
    const count = scans();
    const { calls, spawn } = spawned();

    const report = await run({ readers, entry: ENTRY, spawn }, env('server'));

    expect([report.rounds, count.full(), clock - NOW, flagged(), calls.length]).toEqual([full, full, delay, false, 0]);
  });
});

describe('the wake flag', () => {
  it('gives the known sessions that changed at once, then one full scan after the wait', async () => {
    init();
    const path = mine(1);
    await run();
    const [first, count] = [stamp(), scans()];
    say(path, 'Invented next request.');
    mine(2);
    unwrap(raiseWake(p));
    clock += 10_000;
    const atFirstSleep: unknown[] = [];
    during = () => {
      if (sleeps === 1) atFirstSleep.push(storedEvents(p, idOf(1)).length, stored(2), stamp(), flagged());
    };

    const report = await run();

    expect(atFirstSleep).toEqual([2, [false], first, true]);
    expect([stored(2), count.full(), count.all(), flagged(), report.rounds]).toEqual([[true], 1, 2, false, 1]);
    expect(Date.parse(stamp() as string) - Date.parse(first as string)).toBeGreaterThanOrEqual(60_000);
    expect(clock - Date.parse(first as string)).toBeLessThan(61_000);
  });

  it('that is raised ten times gives one full scan', async () => {
    init();
    mine(1);
    const count = scans();
    for (let at = 0; at < 10; at += 1) unwrap(raiseWake(p));

    await run();

    expect([count.full(), stored(1), flagged()]).toEqual([1, [true], false]);
  });

  it('is removed directly before the full scan', async () => {
    init();
    setStamp(NOW);
    unwrap(raiseWake(p));
    const real = scanModule.scanAgents;
    const atScan: boolean[] = [];
    vi.spyOn(scanModule, 'scanAgents').mockImplementation((project, given) => {
      if (given.knownOnly !== true) atScan.push(flagged());
      return real(project, given);
    });
    const atSleep: boolean[] = [];
    during = () => atSleep.push(flagged());

    await run();

    expect([atScan, atSleep.length > 0, atSleep.every(Boolean)]).toEqual([[false], true, true]);
  });

  it('that is raised during a scan gives a second round', async () => {
    init();
    mine(1);
    const count = scans();
    let raised = false;

    const report = await run({
      readers: reading(() => {
        if (!raised) unwrap(raiseWake(p));
        raised = true;
      }),
    });

    expect([report.rounds, count.full(), flagged(), sleeps > 0]).toEqual([2, 2, false, true]);
  });

  it('that is raised after the release of the pid file is seen', async () => {
    init();
    const count = scans();
    let raised = false;

    const report = await run({
      between: point => {
        if (point === 'after-pid-release' && !raised) unwrap(raiseWake(p));
        raised ||= point === 'after-pid-release';
      },
    });

    expect([report.rounds, count.full(), flagged()]).toEqual([2, 2, false]);
  });

  it.each([
    ['no decision file', 'tool', TABLE],
    ['no active agent', 'hook', CLAUDE_ONLY],
  ])('is removed with no wait with %s', async (_name, reason, table) => {
    unwrap(repairAtStart(p));
    mine(1);
    unwrap(raiseWake(p));
    const count = scans();

    const report = await run({ table }, env(reason));

    expect([flagged(), sleeps, count.all(), report.rounds]).toEqual([false, 0, 0, 1]);
    expect(existsSync(file(AGENTS_CACHE_PATH))).toBe(false);
  });
});

describe('the wait', () => {
  const waiting = (): void => {
    init();
    setStamp(NOW);
    unwrap(raiseWake(p));
  };

  it('holds no lock, so another writer can take it', async () => {
    waiting();
    const free: boolean[] = [];
    during = () => free.push(withLock(p, 0, 2_000, () => ok(true)).ok);

    await run();

    expect([free.length, free.every(Boolean)]).toEqual([240, true]);
  });

  it('keeps the pid file younger than 60 seconds', async () => {
    waiting();
    const ages: number[] = [];
    during = () => ages.push(clock - statSync(pidFile()).mtimeMs);

    await run();

    expect([ages.length, Math.max(...ages) <= 1_000]).toEqual([240, true]);
  });

  it('keeps the pid file young during the read of a long session', async () => {
    init();
    const path = mine(1);
    for (let n = 0; n < 4_500; n += 1) say(path, `message ${n}`);
    const ages: number[] = [];

    await run({
      onStep: step => {
        if (step !== 'generation') return;
        if (ages.length === 0) utimesSync(pidFile(), clock / 1_000, clock / 1_000);
        clock += 25_000;
        ages.push(clock - statSync(pidFile()).mtimeMs);
      },
    });

    expect(stored(1)).toEqual([true]);
    expect([ages.length > 3, Math.max(...ages) < 60_000]).toEqual([true, true]);
  });

  it('stores a queue item that comes in less than one second, and then goes on', async () => {
    waiting();
    const count = scans();
    let queuedAt: number | undefined;
    let storedAt: number | undefined;
    during = () => {
      if (sleeps === 5) {
        claude(1);
        queuedAt = clock;
      }
      if (queuedAt !== undefined && storedAt === undefined && findHeader(p, sid(1)).ok) storedAt = clock;
    };

    const report = await run();

    expect((storedAt as number) - (queuedAt as number)).toBeLessThan(1_000);
    expect([queueNames(p), report.done, report.rounds, count.full()]).toEqual([[], 1, 1, 1]);
    expect(clock - NOW).toBe(60_000);
  });

  it('stores a queue item that comes in less than one second of real time', async () => {
    const fastest = await bestOf(1_000, async () => {
      rmSync(p.root, { recursive: true, force: true });
      newProject();
      init();
      setStamp(Date.now() - 58_000);
      unwrap(raiseWake(p));
      let queuedAt: number | undefined;
      let storedAt: number | undefined;
      const queued = setTimeout(() => {
        claude(1);
        queuedAt = Date.now();
      }, 300);

      await run({
        now: Date.now, pid: {},
        sleep: async ms => {
          if (queuedAt !== undefined && storedAt === undefined && findHeader(p, sid(1)).ok) storedAt = Date.now();
          await new Promise(resolve => setTimeout(resolve, ms));
        },
      });
      clearTimeout(queued);

      return queuedAt === undefined || storedAt === undefined ? false : storedAt - queuedAt;
    });

    expect(fastest).toBeLessThan(1_000);
  }, 30_000);
});

describe('the redaction runners of the scan', () => {
  /** Runners with the start limit of the real one: each slow text costs a thread, and no fifth thread starts. */
  function startLimited() {
    const counts = { made: 0, closed: 0 };
    const makeRunner = (): ThreadRunner => {
      counts.made += 1;
      let failures = 0;
      return {
        redact: (value, cap) => {
          if (failures >= 4) return Promise.resolve(err('IO_ERROR'));
          if (!value.includes('slow')) return Promise.resolve(redactText(value, cap));
          failures += 1;
          return Promise.resolve(ok(REDACTION_DROP));
        },
        spent: () => failures > 0,
        close: () => { counts.closed += 1; },
      };
    };
    return { counts, makeRunner };
  }
  const slow = (sessions: number, texts: number): readonly number[] => {
    const numbers = Array.from({ length: sessions }, (_value, at) => at + 1);
    const prompts = ['Invented request.', ...Array.from({ length: texts }, (_value, at) => `Invented slow request ${at}.`)];
    for (const n of numbers) mine(n, { prompts });
    return numbers;
  };

  it('are not those of Claude Code, so slow texts do not stop an item that comes in', async () => {
    init();
    slow(24, 3);
    const { makeRunner } = startLimited();
    let reads = 0;
    const readers = reading(() => {
      reads += 1;
      if (reads !== 16) return;
      writeSession(p.root, sid(1), turn(p.root, 1, 'slow question'));
      queue(p, 'Stop', sid(1));
    });

    await run({ makeRunner, readers });

    const kept = findHeader(p, sid(1)).ok && JSON.stringify(storedEvents(p, sid(1))).includes('answer 1');
    expect([kept, queueNames(p), errorCodes(p)]).toEqual([true, [], []]);
  });

  it('end the round when they are spent, with no mark on the sessions that are left, and are closed', async () => {
    init();
    const numbers = slow(24, 1);
    const count = (): number => stored(...numbers).filter(Boolean).length;
    const { counts, makeRunner } = startLimited();

    await run({ makeRunner });

    expect([count(), errorCodes(p), counts.closed === counts.made, counts.made]).toEqual([16, [], true, 16]);
    await run({ makeRunner });
    expect(count()).toBe(24);
  });

  it('are closed after a worker that ends with an error', async () => {
    init();
    slow(1, 1);
    const { counts, makeRunner } = startLimited();

    const result = await worked({ makeRunner, between: () => { throw new Error('invented'); } });

    expect([result.ok, counts.made, counts.closed]).toEqual([false, 1, 1]);
  });
});

describe('the next worker', () => {
  const next = async (over: Partial<WorkerOptions> = {}) => {
    const { calls, spawn } = spawned();
    const report = await run({ entry: ENTRY, spawn, maxRounds: 1, ...over });
    return { calls, report };
  };

  it('is started one time at the round limit while the scan has more, with the same reason and variables', async () => {
    init();
    for (const n of [1, 2]) mine(n);

    const { calls } = await next({ scanLimits: { files: 1 } });

    expect(calls.map(call => [
      call.args.includes(ENTRY), call.env[NAMES.startReasonEnv], call.env['CODEX_HOME'], call.env[NAMES.projectRootEnv], call.pid,
    ])).toEqual([[true, 'hook', codexHome, p.root, false]]);
  });

  it('is started when the flag is still there at the round limit', async () => {
    init();
    mine(1);
    let raised = false;

    const { calls } = await next({
      readers: reading(() => {
        if (!raised) unwrap(raiseWake(p));
        raised = true;
      }),
    });

    expect([calls.length, flagged()]).toEqual([1, true]);
  });

  it('continues a watch wake with server rights and no new watch', async () => {
    init();
    const { calls, spawn } = spawned();

    await run({ entry: ENTRY, spawn, maxRounds: 1 }, env('watch'));

    expect([flagged(), calls.map(call => call.env[NAMES.startReasonEnv])]).toEqual([true, ['server']]);
  });

  it('is not started with no progress and no flag', async () => {
    init();
    vi.spyOn(scanModule, 'scanAgents').mockResolvedValue(ok({
      outcome: 'ran', agents: {}, added: 0, more: true, nextWake: false, progress: false, stamp: null, limits: ['checks'],
    }));

    const { calls, report } = await next({ maxRounds: 3 });

    expect([calls.length, report.rounds]).toEqual([0, 1]);
  });
});

describe('expiry', () => {
  const setDays = (): void => writeFileSync(join(p.root, archivePath(NAMES.config)), '{"retention_days":30}', { mode: 0o600 });
  const OLD = '2026-01-01T00:00:00.000Z';

  it('takes the new events of a scan as work, one time a day at most', async () => {
    init();
    setDays();
    mine(1, { at: OLD });

    await run();

    expect(unwrap(readTombstones(p))).toMatchObject([{ session_id: idOf(1), reason: 'retention' }]);
    const last = unwrap(readState(p)).last_expiry_at;
    captureIndexed(p, sid(9), [{ text: 'dusty old turn', ts: OLD }]);
    mine(2);
    clock += 3_600_000;
    await run();

    expect([unwrap(readState(p)).last_expiry_at, unwrap(readTombstones(p)).length]).toEqual([last, 1]);
  });
});

describe('a failed scan', () => {
  it.each([
    ['a code', () => Promise.resolve(err('IO_ERROR')), 'IO_ERROR'],
    ['a throw', () => Promise.reject(new Error('invented')), 'INTERNAL'],
  ] as const)('with %s is logged and does not stop the capture of Claude Code', async (_name, fails, code) => {
    init();
    const id = claude(1);
    unwrap(raiseWake(p));
    vi.spyOn(scanModule, 'scanAgents').mockImplementation(fails);
    const { calls, spawn } = spawned();

    const report = await run({ entry: ENTRY, spawn });

    expect([report.outcome, report.done, report.rounds, findHeader(p, id).ok]).toEqual(['ran', 1, 1, true]);
    expect([errorCodes(p), calls.length]).toEqual([[code], 0]);
  });

  it('with NOT_ACTIVE stops the worker', async () => {
    init();
    vi.spyOn(scanModule, 'scanAgents').mockResolvedValue(err('NOT_ACTIVE'));

    expect(await worked()).toEqual(err('NOT_ACTIVE'));
  });
});

describe('a managed project', () => {
  const YES = '2026-12-14T00:00:00.000Z';
  const MARK = 'a'.repeat(32);

  function consent(projects: Record<string, unknown>): NodeJS.ProcessEnv {
    const path = join(p.root, 'fixture-consent.json');
    writeFileSync(path, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects }), { mode: 0o600 });
    return { ...env(), [NAMES.consentFileEnv]: path };
  }

  // Before consent the worker stops at its start. After it, the worker runs and removes the flag.
  it.each([
    ['before', {}, false, true], ['after', { state: 'on', id: MARK, at: YES }, true, false],
  ])('stores no session of another agent %s consent', async (_name, entry, runs, raised) => {
    init();
    mine(1);
    unwrap(raiseWake(p));
    rmSync(file(AGENTS_PATH));
    const environment = consent(Object.keys(entry).length === 0 ? {} : { [join(p.root, NAMES.gitDir)]: entry });
    const id = claude(1);
    unwrap(writeConsentMark(p, id, MARK));
    const count = scans();

    const result = await worked({}, environment);

    expect([result.ok, findHeader(p, id).ok, flagged()]).toEqual([runs, runs, raised]);
    expect([stored(1), count.all(), sleeps]).toEqual([[false], 0, 0]);
    expect([existsSync(file(AGENTS_PATH)), existsSync(file(AGENTS_CACHE_PATH))]).toEqual([false, false]);
  });
});

describe('a table with no other agent', () => {
  it('gives a hook worker the decision file and nothing else of the scan', async () => {
    mine(1);
    const id = claude(1);
    const count = scans();

    const report = unwrap(await runWorker(p, { table: CLAUDE_ONLY, now: () => clock, sleep }, env()));

    expect([report.done, findHeader(p, id).ok, stored(1), count.all()]).toEqual([1, true, [false], 0]);
    expect([existsSync(file(AGENTS_PATH)), existsSync(file(AGENTS_CACHE_PATH))]).toEqual([true, false]);
  });
});

describe('the machine list and the entries of other agents', () => {
  const machineFolder = (): string => join(homedir(), NAMES.machineDir);
  const settings = (): string => join(codexHome, 'config.toml');
  let fakes: FakeAgents;
  let tool: string;
  let kimiHome: string;
  beforeEach(() => {
    fakes = installFakeAgents(['codex']);
    kimiHome = join(homedir(), '.kimi-code');
    unwrap(install(p));
    tool = join(realpathSync(homedir()), 'tool-entry.js');
    writeFileSync(tool, '');
  });
  afterEach(() => {
    fakes.dispose();
    for (const path of [machineFolder(), kimiHome, join(homedir(), '.codex'), tool]) rmSync(path, { recursive: true, force: true });
  });

  const WITH_KIMI = fixedTable('codex', 'kimi-code');
  const environment = (reason = 'hook'): NodeJS.ProcessEnv => ({ ...env(reason), PATH: fakes.dir });
  /** A worker whose bin is a file, so that its entries can name it. */
  const work = (reason = 'hook', over: Partial<WorkerOptions> = {}) =>
    worked({ entry: tool, spawn: spawned().spawn, ...over }, environment(reason));
  const machine = () => {
    const read = unwrap(readMachineFile(homedir()));
    return read.state === 'valid' ? read.file : { v: 1, projects: [], entries: [] };
  };
  const tried = (): number | undefined => unwrap(readCache(p)).tried;
  const manage = (): void => {
    const path = join(p.root, NAMES.dataDir, NAMES.project);
    const record = JSON.parse(readFileSync(path, 'utf8')) as object;
    writeFileSync(path, JSON.stringify({ ...record, managed: true, consent_file: join(p.root, 'consent.json') }));
  };

  it('lists the project and adds the entry of an agent after the capture of Claude Code', async () => {
    const id = claude(1);
    const pid = vi.spyOn(pidModule, 'touchWorkerPid');
    const real = entriesModule.setUpEntries;
    let seen: unknown;
    let touched = 0;
    vi.spyOn(entriesModule, 'setUpEntries').mockImplementation((project, given) => {
      seen = [findHeader(p, id).ok, queueNames(p)];
      const before = pid.mock.calls.length;
      const result = real(project, given);
      touched = pid.mock.calls.length - before;
      return result;
    });

    unwrap(await work());

    expect(seen).toEqual([true, []]);
    expect(machine().projects).toEqual([{ id: p.projectId, root: p.root, store: p.storeDir }]);
    expect(machine().entries.map(entry => [entry.agent, entry.file])).toEqual([['codex', settings()]]);
    expect(readFileSync(settings(), 'utf8')).toContain(JSON.stringify(tool));
    expect([fakes.calls().length, touched]).toEqual([3, 3]);
    expect(tried()).toBe(clock);
  });

  it.each([
    ['hook', true, true], ['command', true, true], ['server', false, false], ['tool', false, false],
  ])('lists and changes settings for the reason %s as the reason allows', async (reason, lists, changes) => {
    init();
    unwrap(await work(reason));
    expect([machine().projects.length === 1, existsSync(settings())]).toEqual([lists, changes]);
  });

  it.each([
    ['opencode', 'OPENCODE_CONFIG_DIR', 'moved', 'opencode.json'],
    ['crush', 'CRUSH_GLOBAL_CONFIG', 'moved', 'crush.json'],
    ['opencode', 'XDG_CONFIG_HOME', 'moved/opencode', 'opencode.json'],
    ['crush', 'XDG_CONFIG_HOME', 'moved/crush', 'crush.json'],
  ] as const)('changes only the settings of %s named by %s', async (agent, variable, moved, name) => {
    const home = homedir();
    const other = join(home, '.config', agent);
    const chosen = join(codexHome, moved);
    const write = (folder: string) => {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = join(folder, name);
      writeFileSync(file, '{}\n', { mode: 0o600 });
      utimesSync(file, new Date(BEFORE), new Date(BEFORE));
      return file;
    };
    const unused = write(other);
    const used = write(chosen);
    const table = fixedTable(agent);
    try {
      const source = { ...environment(), [variable]: join(codexHome, 'moved') };
      unwrap(await worked({ entry: tool, table, spawn: spawned().spawn }, spawnedEnv(source, p.root, 'hook', table)));

      expect(readFileSync(used, 'utf8')).toContain(JSON.stringify(tool));
      expect(readFileSync(unused, 'utf8')).toBe('{}\n');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('writes no OpenCode entry when its settings path is invalid', async () => {
    const folder = join(homedir(), '.config/opencode');
    const file = join(folder, 'opencode.json');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(file, '{}\n', { mode: 0o600 });
    utimesSync(file, new Date(BEFORE), new Date(BEFORE));
    const table = fixedTable('opencode');
    try {
      const source = { ...environment(), OPENCODE_CONFIG_DIR: 'relative' };
      unwrap(await worked({ entry: tool, table, spawn: spawned().spawn }, spawnedEnv(source, p.root, 'hook', table)));

      expect(readFileSync(file, 'utf8')).toBe('{}\n');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  describe('with Goose on the machine, and a settings file that it can write new', () => {
    const GOOSE = fixedTable('goose');
    const pluginFile = (): string => join(homedir(), '.agents/plugins/archive/.mcp.json');
    const ours = (): string => `${JSON.stringify({ mcpServers: {
      archive: { command: process.execPath, args: [tool, 'mcp', '--agent', 'goose'] },
    } })}\n`;
    const made = ['.agents', '.local/share/goose', '.config/goose'].map(path => join(homedir(), path));
    beforeEach(() => {
      for (const [folder, name, text] of [
        ['.local/share/goose/sessions', 'sessions.db', ''], ['.config/goose', 'config.yaml', 'GOOSE_MODE: auto\n'],
      ] as const) {
        mkdirSync(join(homedir(), folder), { recursive: true, mode: 0o755 });
        writeFileSync(join(homedir(), folder, name), text);
      }
      init();
    });
    afterEach(() => { for (const path of made) rmSync(path, { recursive: true, force: true }); });

    it('makes no file of Goose, which only init does', async () => {
      unwrap(await work('hook', { table: GOOSE }));

      expect([existsSync(join(homedir(), '.agents')), machine().entries]).toEqual([false, []]);
    });

    it('takes the row of a file that holds our bytes', async () => {
      mkdirSync(join(homedir(), '.agents/plugins/archive'), { recursive: true, mode: 0o700 });
      writeFileSync(pluginFile(), ours(), { mode: 0o600 });
      // A file that changed just now waits.
      utimesSync(pluginFile(), new Date(BEFORE), new Date(BEFORE));

      unwrap(await work('hook', { table: GOOSE }));

      expect(machine().entries.map(entry => [entry.agent, entry.file])).toEqual([['goose', realpathSync(pluginFile())]]);
      expect(readFileSync(pluginFile(), 'utf8')).toBe(ours());
    });
  });

  it('writes no machine list and starts no program with no other agent on the machine', async () => {
    init();

    unwrap(await worked({ entry: tool, spawn: spawned().spawn }, { ...environment(), CODEX_HOME: join(codexHome, 'none') }));

    expect([existsSync(machineFolder()), fakes.calls()]).toEqual([false, []]);
  });

  it('changes settings for the reason server only for a project that is listed', async () => {
    init();
    unwrap(listProject(p, homedir()));
    unwrap(await work('server'));
    expect(existsSync(settings())).toBe(true);
    rmSync(settings());
    unwrap(await work('tool'));
    expect(existsSync(settings())).toBe(false);
  });

  it.each(['hook', 'command', 'server', 'tool'])('takes a project that is managed now off the list, for the reason %s', async reason => {
    init();
    unwrap(listProject(p, homedir()));
    manage();

    await work(reason);

    expect(machine().projects).toEqual([]);
    expect([machine().entries, fakes.calls()]).toEqual([[], []]);
  });

  it.each(['hook', 'command'])('does not list a project again after its uninstall, for the reason %s', async reason => {
    init();
    unwrap(uninstall(p));

    unwrap(await work(reason));

    expect([existsSync(machineFolder()), fakes.calls(), existsSync(settings())]).toEqual([false, [], false]);
  });

  it('takes the project and its entry out again when the install record goes during the listing', async () => {
    init();
    unwrap(await work());
    expect([machine().projects.length, machine().entries.length]).toEqual([1, 1]);
    const real = machineModule.listProject;
    vi.spyOn(machineModule, 'listProject').mockImplementation((project, home) => {
      const listed = real(project, home);
      unwrap(uninstall(p));
      return listed;
    });

    unwrap(await work());

    expect([machine().projects, machine().entries]).toEqual([[], []]);
    expect(readFileSync(settings(), 'utf8')).not.toContain(JSON.stringify(tool));
  });

  it('gives a copy of a listed project no entry', async () => {
    const original = unwrap(checkActiveProject(initializedRoot(true)));
    unwrap(listProject(original, homedir()));
    init();

    unwrap(await work());

    expect(machine().projects).toEqual([{ id: original.projectId, root: original.root, store: original.storeDir }]);
    expect([machine().entries, fakes.calls(), existsSync(settings())]).toEqual([[], [], false]);
    rmSync(original.root, { recursive: true, force: true });
  });

  it('tries an agent with no row one time in an hour, and repairs a dead path at each run', async () => {
    const run = (over: Partial<WorkerOptions> = {}) => work('hook', { table: WITH_KIMI, ...over });
    const old = join(homedir(), 'old-entry.js');
    writeFileSync(old, '');
    unwrap(await run({ entry: old }));
    expect(tried()).toBe(clock);
    mkdirSync(kimiHome, { mode: 0o755 });
    rmSync(old);
    const first = clock;

    clock += 59 * 60 * 1_000;
    // The quiet time of a settings file is counted from the clock of the run.
    utimesSync(settings(), new Date(first - 3_600_000), new Date(first - 3_600_000));
    unwrap(await run());
    expect(readFileSync(settings(), 'utf8')).toContain(JSON.stringify(tool));
    expect([existsSync(join(kimiHome, 'mcp.json')), tried()]).toEqual([false, first]);

    clock += 2 * 60 * 1_000;
    unwrap(await run());
    expect([existsSync(join(kimiHome, 'mcp.json')), tried()]).toEqual([true, clock]);
  });

  it('logs a code for a failure and still captures', async () => {
    mkdirSync(machineFolder(), { mode: 0o755 });
    chmodSync(machineFolder(), 0o755);
    const id = claude(1);

    const report = unwrap(await work());

    expect([report.done, findHeader(p, id).ok, fakes.calls()]).toEqual([1, true, []]);
    expect(errorCodes(p)).toContain('UNTRUSTED_FILE');
  });

  it.each([['a relative HOME', 'home'], ['no HOME', undefined]])('does no machine work with %s', async (_name, value) => {
    const { HOME: _home, ...rest } = environment();
    await worked({ entry: tool, spawn: spawned().spawn }, { ...rest, ...(value === undefined ? {} : { HOME: value }) });
    expect([existsSync(machineFolder()), existsSync(settings()), fakes.calls()]).toEqual([false, false, []]);
  });

  it('writes nothing into the home folder and reads no settings file with no other agent active', async () => {
    mkdirSync(join(homedir(), '.codex'), { mode: 0o755 });
    mkdirSync(kimiHome, { mode: 0o755 });
    writeFileSync(join(kimiHome, 'mcp.json'), 'not JSON');
    const read = vi.spyOn(textModule, 'readGuarded');
    const count = vi.spyOn(entriesModule, 'setUpEntries');

    unwrap(await runWorker(p, { table: CLAUDE_ONLY, entry: tool, spawn: spawned().spawn, now: () => clock, sleep }, environment()));

    expect([existsSync(machineFolder()), fakes.calls(), read.mock.calls, count.mock.calls]).toEqual([false, [], [], []]);
    expect(readdirSync(join(homedir(), '.codex'))).toEqual([]);
  });
});

/** Every name and byte of the data folder of the project: events, headers, indexes and logs. */
const everything = (): string => Object.entries(snapshot(join(p.root, NAMES.dataDir)))
  .map(([name, value]) => `${name}\n${value.startsWith('file ')
    ? Buffer.from(value.split(' ')[2] as string, 'base64').toString('latin1') : value}`)
  .join('\n');
/** The header lines of the hits of a search. */
const hitsOf = (query: string): string[] =>
  unwrap(search(p, { query })).split('\n').filter(line => line.startsWith('[') && line.endsWith(']') && line.includes('|'));

describe.each(AGENT_FORMS)('the whole way of a %s agent', form => {
  let root: string;
  let db: InventedAgent;
  let zone: string | undefined;

  beforeEach(() => {
    // The start lines of Aider are a local time.
    zone = process.env['TZ'];
    process.env['TZ'] = 'UTC';
    root = realpathSync(mkdtempSync(join(homedir(), 'agent-database-')));
    db = inventedAgent(form, root);
  });
  afterEach(() => {
    if (zone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = zone;
    rmSync(root, { recursive: true, force: true });
  });

  const table = () => fixedTable(db.agent);
  /** A store as `init` sets it up, with the decision for each session of the project. */
  const joined = (): void => {
    unwrap(repairAtStart(p));
    unwrap(coverAllAgents(p, { table: table(), clock: () => NOW }));
  };
  const work = () => run({ table: table() }, { ...env(), ...db.env });
  const sessionOf = (added: string): SessionId => unwrap(sessionIdFor('reader', db.agent, nativeIdOf(p, db, added)));
  const known =(native: string): boolean => findHeader(p, sessionOf(native)).ok;
  const texts = (native: string): string[] => (known(native) ? storedEvents(p, sessionOf(native)).map(event => event.text) : []);
  const add = (name: string, at = AFTER, folder = p.root): string => db.add(name, { folder, at });
  const talk = (name: string, words: string): void => {
    db.prompt(name, `${words} request.`);
    db.answer(name, `${words} reply.`);
  };

  it('stores each session of the project after init, also an older one, none of another project, and nothing twice', async () => {
    joined();
    const older = add('ses_old', BEFORE);
    talk('ses_old', 'Older');
    const newer = add('ses_new');
    talk('ses_new', 'Newer');
    const other = join(root, 'other');
    mkdirSync(other);
    runGit(other, ['init', '-q']);
    const elsewhere = add('ses_other', AFTER, other);
    talk('ses_other', 'Elsewhere');

    await work();
    const first = [texts(older), texts(newer), known(elsewhere)];
    clock += 3_600_000;
    await work();

    expect(first).toEqual([['Older request.', 'Older reply.'], ['Newer request.', 'Newer reply.'], false]);
    expect([texts(older), texts(newer), known(elsewhere)]).toEqual(first);
    expect(everything()).not.toContain('Elsewhere');
  });

  it('stores only a session that starts after the decision, with no init', async () => {
    const older = add('ses_old', BEFORE);
    talk('ses_old', 'Older');
    const newer = add('ses_new');
    talk('ses_new', 'Newer');

    await work();

    expect([known(older), texts(newer)]).toEqual([false, ['Newer request.', 'Newer reply.']]);
  });

  // Cline and Aider have no server.
  it.runIf(form !== 'cline' && form !== 'aider')(
    'takes in new rows of a stored session in the round that the wake flag of its MCP server gives', async () => {
    joined();
    const session = add('ses_1');
    db.prompt('ses_1', 'First request.');
    await work();
    db.prompt('ses_1', 'Second request.');
    clock += 10_000;
    await work();
    const unwoken = texts(session);
    const served = servedProject(p.root);
    await converse(streams => runAgentMcpServer(db.agent, streams, {
      cwd: () => p.root, env: { HOME: served.home, ...db.env }, table: table(),
    }), [line(initialize(SUPPORTED_PROTOCOL_VERSIONS[0])), line(call(2, 'search', { query: 'request' }))]);
    const raised = flagged();

    await work();
    rmSync(served.home, { recursive: true, force: true });

    expect([unwoken, raised, texts(session)]).toEqual([['First request.'], true, ['First request.', 'Second request.']]);
  });

  // Aider has no tool call.
  it('gives a prompt, an answer and a tool call to a search that names the agent, and to a show with its context', async () => {
    joined();
    const session = add('ses_1');
    db.prompt('ses_1', 'Rename the quillwort module.');
    db.answer('ses_1', 'The zebrawood export is done.');
    db.shell?.('ses_1', 'ls marigold', 'fennel.ts');
    const words = ['quillwort', 'zebrawood', ...(db.shell === undefined ? [] : ['marigold', 'fennel'])];

    await work();

    for (const word of words) {
      const headers = hitsOf(word);
      expect([word, headers.length, headers[0]?.endsWith(`| ${db.agent}]`)]).toEqual([word, 1, true]);
    }
    const shown = unwrap(show(p, { citation: `${sessionOf(session).slice(0, 8)}#2`, context: 10 }));
    for (const word of words) expect(shown).toContain(word);
  });

  it('stores no new session and no new row while the agent is off', async () => {
    joined();
    const session = add('ses_1');
    talk('ses_1', 'First');
    await work();
    const decision = JSON.parse(readFileSync(file(AGENTS_PATH), 'utf8')) as object;
    writeFileSync(file(AGENTS_PATH), JSON.stringify({ ...decision, off: [db.agent] }), { mode: 0o600 });
    talk('ses_1', 'Second');
    const later = add('ses_2');
    talk('ses_2', 'Third');
    clock += 3_600_000;

    await work();

    expect([texts(session), known(later)]).toEqual([['First request.', 'First reply.'], false]);
  });

  // Crush and Aider have their test of a forgotten session beside their readers, with a copy in their own form.
  it.runIf(DATABASE_FORMS.some(one => one === form))('does not store a forgotten session again, also not as a copy in the same database', async () => {
    joined();
    const session = add('ses_1');
    db.prompt('ses_1', 'Keep the secret lighthouse plan.');
    db.answer('ses_1', 'The lighthouse plan is kept.');
    db.prompt('ses_1', 'Add the harbor step to it.');
    await work();
    expect(texts(session)).toHaveLength(3);
    unwrap(forgetSessions(p, [sessionOf(session)]));
    db.prompt('ses_1', 'A later row of the lighthouse session.');
    const copy = db.copy!('ses_1', 'ses_2', { folder: p.root, at: '2026-12-29T14:00:00.000Z' });
    db.prompt('ses_2', 'A request of the fork alone.');
    clock = Date.parse('2026-12-29T15:00:00.000Z');

    await work();

    const stored = everything();
    expect([texts(session), known(copy), ['lighthouse', 'harbor'].filter(word => stored.includes(word)), hitsOf('lighthouse')])
      .toEqual([[], false, [], []]);
    // The copy is held for the forgotten text in it, not lost: a person can let it in, and then it is stored.
    unwrap(appendHeld(p, [{ v: 1, let_in: sessionOf(copy) }]));
    clock += 3_600_000;
    await work();
    expect([texts(session), texts(copy).at(-1)]).toEqual([[], 'A request of the fork alone.']);
  });

  // For Aider the text of the file is in an edit block of an answer.
  it('keeps a value of .env from a file that the agent reads in no file of the store, no search result and no log', async () => {
    const value = '4821-0093';
    const control = '7350-6612';
    const opens = (code: string): string => `the gate opens at ${code}`;
    joined();
    add('ses_1');
    db.prompt('ses_1', 'Read the gate notes.');
    // The same line from a plain file is stored, so no redaction rule masks its form.
    db.readFile('ses_1', 'notes.txt', opens(control));
    db.prompt('ses_1', 'Read the env file.');
    db.readFile('ses_1', '.env', opens(value));
    db.prompt('ses_1', 'Say when both files are read.');
    db.answer('ses_1', 'Both files are read.');

    await work();
    const found = unwrap(search(p, { query: 'gate opens' }));
    const held = everything();

    expect([found.includes(opens(control)), found.includes(value), hitsOf(value)]).toEqual([true, false, []]);
    expect([held.includes(opens(control)), held.includes(value)]).toEqual([true, false]);
  });
});

describe.each(['opencode-1', 'opencode-2'] as const)('the release table with sessions of Goose, %s, Crush, Cline and Aider', form => {
  let root: string;

  beforeEach(() => { root = realpathSync(mkdtempSync(join(homedir(), 'agent-database-'))); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('stores each of them, changes nothing beside them, and logs nothing', async () => {
    const databases = [inventedDatabase('goose', root), inventedDatabase(form, root)];
    const sessions = databases.map(db => {
      const native = db.add('ses_1', { folder: p.root, at: AFTER });
      db.prompt('ses_1', `An invented request to ${db.agent}.`);
      return unwrap(sessionIdFor('reader', db.agent, native));
    });
    const cline = join(root, 'cline-sessions');
    writeCline(cline, { cwd: p.root, messages: [clinePrompt('m01', 'An invented request to cline.')] });
    sessions.push(unwrap(sessionIdFor('reader', unwrap(parseAgentKey('cline')), CLINE_SESSION)));
    // The database of Crush and the history of Aider are in the project.
    const inProject = (['crush', 'aider'] as const).map(agent => inventedAgent(agent, root));
    const added = inProject.map(one => {
      const id = one.add('ses_1', { folder: p.root, at: AFTER });
      one.prompt('ses_1', `An invented request to ${one.agent}.`);
      one.answer('ses_1', 'An invented reply.');
      return [one, id] as const;
    });
    const beside = () => [snapshot(root), snapshot(join(p.root, '.crush')), readFileSync(join(p.root, HISTORY_FILE), 'utf8')];
    const before = beside();
    unwrap(repairAtStart(p));
    sessions.push(...added.map(([one, id]) => unwrap(sessionIdFor('reader', one.agent, nativeIdOf(p, one, id)))));
    unwrap(coverAllAgents(p, { table: AGENT_TABLE, clock: () => NOW }));

    await run({ table: AGENT_TABLE }, {
      ...env(), ...databases[0]!.env, ...databases[1]!.env, ...inProject[0]!.env, CLINE_SESSION_DATA_DIR: cline,
    });

    const decision = Object.keys((JSON.parse(readFileSync(file(AGENTS_PATH), 'utf8')) as { agents: object }).agents);
    expect(sessions.map(id => findHeader(p, id).ok)).toEqual([true, true, true, true, true]);
    expect(decision).toEqual(expect.arrayContaining(['goose', 'opencode', 'crush', 'cline', 'aider']));
    expect([errorCodes(p), beside()]).toEqual([[], before]);
    expect(['.config/goose', '.config/opencode'].filter(folder => existsSync(join(homedir(), folder)))).toEqual([]);
  });
});
