import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES, err, ok, parseAgentKey } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { rolloutLine, thread, writeRollout } from '../../../tests/helpers/codex-rollout.js';
import type { Rollout } from '../../../tests/helpers/codex-rollout.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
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
import { AGENT_TABLE } from '../src/agents/table.js';
import { raiseWake, wakeRaised } from '../src/agents/wake.js';
import { knownSessions } from '../src/capture/catchup.js';
import { writeConsentMark } from '../src/capture/consent.js';
import type { SpawnFunction } from '../src/capture/spawn.js';
import type { WorkerOptions } from '../src/capture/worker.js';
import { archivePath, storePath } from '../src/guards.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { redactText } from '../src/redact/engine.js';
import { REDACTION_DROP } from '../src/redact/runner.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { findHeader } from '../src/store/headers.js';
import { AGENTS_CACHE_PATH, AGENTS_PATH } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState } from '../src/store/state.js';
import { readTombstones } from '../src/store/tombstones.js';
import { runGit } from '../../../tests/helpers/git.js';

const CODEX = unwrap(parseAgentKey('codex'));
const codex = AGENT_READERS.find(reader => reader.agent === 'codex') as AgentReader;
const TABLE = AGENT_TABLE.map(row => (row.key === 'codex' ? { ...row, active: true } : row));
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
  p = unwrap(checkActiveProject(initializedRoot(true)));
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
    ['no active agent', 'hook', AGENT_TABLE],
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

  it('is not started with no progress and no flag', async () => {
    init();
    vi.spyOn(scanModule, 'scanAgents').mockResolvedValue(ok({
      outcome: 'ran', agents: {}, added: 0, more: true, progress: false, stamp: null, limits: ['checks'],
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

describe('the real table', () => {
  it('gives a hook worker the decision file and nothing else of the scan', async () => {
    mine(1);
    const id = claude(1);
    const count = scans();

    const report = unwrap(await runWorker(p, { now: () => clock, sleep }, env()));

    expect([report.done, findHeader(p, id).ok, stored(1), count.all()]).toEqual([1, true, [false], 0]);
    expect([existsSync(file(AGENTS_PATH)), existsSync(file(AGENTS_CACHE_PATH))]).toEqual([true, false]);
  });
});
