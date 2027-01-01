import { copyFileSync, chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok, parseAgentId, parseCitation } from '@internal/contract';
import type { Citation, ErrorCode, SessionId } from '@internal/contract';
import { costsNoSlot, costsNothing } from '../../src/core/daily-budget.js';
import { UNKNOWN_USAGE } from '../../src/core/envelope.js';
import { curationErr } from '../../src/core/errors.js';
import { INSTALL_RECORD_NAME, encodeInstallRecord } from '../../src/core/install.js';
import type { CurationErrorCode, ShellResult } from '../../src/core/errors.js';
import type { CuratorDelta, ItemId } from '../../src/core/schema.js';
import { closeStore, createStore, openStore } from '../../src/shell/db.js';
import { logCuratorCall } from '../../src/shell/errlog.js';
import { git } from '../../src/shell/git.js';
import { install } from '../../src/shell/install.js';
import type { EnvMap } from '../../src/shell/install.js';
import { archive, noStages } from '../../src/shell/ports.js';
import { runCurator } from '../../src/shell/spawn.js';
import type { CuratorRequest, CuratorRun, Timers } from '../../src/shell/spawn.js';
import { readSnapshot } from '../../src/shell/store.js';
import type { StoreSnapshot } from '../../src/shell/store.js';
import { createWorkerDeps, runWorker } from '../../src/shell/worker.js';
import type { WorkerArchive, WorkerDeps, WorkerOutcome } from '../../src/shell/worker.js';
import type { ScanLimits } from '../../src/shell/worker-scan.js';
import { stoppedClock } from './busy.js';
import { makeFormat1 } from './schema-v1.js';
import { createTestProject } from './env.js';
import type { TestProject } from './env.js';
import { createRecordWriter, sessionId } from './real-archive.js';
import type { RecordWriter } from './real-archive.js';

// A worker run on a real archive project and a real store. The model child is a script that the test queues, or the
// fake `claude` command. The clock, the timers, the umask and the random sources are the test's own.

export const T0 = 1_700_000_000_000;
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const LIMIT = { remainingMs: () => 2_000 };

export function good<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

/** The environment that a hook gives to a detached worker of the project: the checkout, the guard and the root. */
export function startEnv(project: TestProject): EnvMap {
  return {
    [NAMES.claudeProjectDirEnv]: project.root, [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: project.project.root,
  };
}

// ---- the model child as a script ----

export type Behaviour = (request: CuratorRequest) => CuratorRun;

const stopped = async (): Promise<ShellResult<void>> => ok(undefined);

/** A child that answers at once with the deltas that `make` builds from the request. */
export const answer = (make: (request: CuratorRequest) => readonly CuratorDelta[]): Behaviour =>
  request => ({ result: Promise.resolve(ok(make(request))), stop: stopped });

/** A child that fails with `code` and has no token counts. */
export const fail = (code: CurationErrorCode): Behaviour => request => {
  if (costsNothing(code, UNKNOWN_USAGE)) request.refund?.(costsNoSlot(code, UNKNOWN_USAGE));
  return { result: Promise.resolve(curationErr(code)), stop: stopped };
};

/** A child that fails with a code of the archive contract. */
export const failArchive = (code: ErrorCode): Behaviour =>
  () => ({ result: Promise.resolve(err(code)), stop: stopped });

export interface Hanging {
  readonly behaviour: Behaviour;
  /** The number of stop calls that the child got. */
  readonly stops: () => number;
  /** The request that the child got, once it started. */
  readonly started: () => boolean;
}

/** A child that never answers. A stop call ends it with the stale code, as the real child does. */
export function hang(): Hanging {
  let stops = 0;
  let started = false;
  const behaviour: Behaviour = () => {
    started = true;
    let finish: (value: ShellResult<readonly CuratorDelta[]>) => void = () => undefined;
    const result = new Promise<ShellResult<readonly CuratorDelta[]>>(resolve => { finish = resolve; });
    return {
      result,
      stop: async () => {
        stops += 1;
        finish(curationErr('CURATION_STALE'));
        return ok(undefined);
      },
    };
  };
  return { behaviour, stops: () => stops, started: () => started };
}

/** The citations of the first `count` main-agent user events of the batch that the model got. */
export function userCitations(request: CuratorRequest, count: number): readonly Citation[] {
  const found: Citation[] = [];
  for (const [key, evidence] of request.batch.batch) {
    if ('deleted' in evidence || evidence.kind !== 'user' || evidence.agent !== 'main') continue;
    found.push(good(parseCitation(key)));
    if (found.length === count) break;
  }
  if (found.length < count) throw new Error(`The batch holds ${found.length} user events, not ${count}`);
  return found;
}

export const cite = (session: SessionId, seq: number): Citation => good(parseCitation(`${session}#${seq}`));

const helper = parseAgentId('helper');
if (!helper.ok) throw new Error('The test agent id is not valid');
/** The agent field of an event that a subagent wrote. */
export const SUBAGENT = `sub:${helper.value}` as const;

/** The session ids of the events that a request sent, without repeats, in the order of the pack. */
export const sentSessions = (request: CuratorRequest): readonly string[] =>
  [...new Set([...request.batch.batch.keys()].map(key => key.split('#')[0] ?? ''))];

export interface Stopper {
  /** The `onStop` of the worker deps. */
  readonly onStop: (listener: () => void) => () => void;
  /** Call every listener that is set, as a forget that needs the child to end does. */
  trigger(): void;
}

export function stopper(): Stopper {
  const listeners = new Set<() => void>();
  return {
    onStop: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    trigger: () => { for (const listener of listeners) listener(); },
  };
}

let counter = 0;

/** An `add` delta of a new lesson, with text that passes the text rules. The title is unique. */
export function addLesson(citations: readonly Citation[], label = `Lesson ${(counter += 1)}`): CuratorDelta {
  return {
    kind: 'add', citations,
    fields: {
      type: 'lesson', title: label, line: `Keep the rule of ${label} in view.`,
      body: `The user asked for the rule of ${label}.`, why: `The user repeated the rule of ${label} in a later session.`,
    },
  };
}

export function applied(itemId: ItemId, citations: readonly Citation[]): CuratorDelta {
  return { kind: 'applied', itemId, citations, reason: 'The rule applied here.' };
}

export function contradicted(itemId: ItemId, citations: readonly Citation[]): CuratorDelta {
  return { kind: 'contradicted', itemId, citations, reason: 'The user chose the opposite.' };
}

// ---- the archive port with counters ----

const PORT_KEYS = [
  'appendFeedback', 'checkActiveProject', 'checkClaudeDir', 'copyGroups', 'currentCursor', 'guardPath', 'listDeletions',
  'listRecentSessions', 'listSessions', 'projectFolders', 'readAnchorSibling', 'readEvents', 'removeAnchorSibling',
  'resolveCitation', 'scanSecrets', 'sessionOrigins', 'writeAnchorSibling',
] as const satisfies readonly (keyof WorkerArchive)[];

export interface Tap {
  readonly archive: WorkerArchive;
  /** The number of calls of each port function. The object is live. */
  readonly calls: Record<keyof WorkerArchive, number>;
  /** Each call of `readEvents`, in order. */
  readonly reads: Array<{ readonly sessionId: string; readonly afterSeq: number; readonly kinds: readonly string[] }>;
}

export function tapArchive(over: Partial<WorkerArchive> = {}): Tap {
  const source: WorkerArchive = { ...archive, ...over };
  const calls = Object.fromEntries(PORT_KEYS.map(key => [key, 0])) as Record<keyof WorkerArchive, number>;
  const reads: Tap['reads'] = [];
  const wrapped = Object.fromEntries(PORT_KEYS.map(key => [key, (...args: unknown[]) => {
    calls[key] += 1;
    if (key === 'readEvents') {
      const [, id, options] = args as [unknown, string, { afterSeq: number; kinds: readonly string[] }];
      reads.push({ sessionId: id, afterSeq: options.afterSeq, kinds: options.kinds });
    }
    return (source[key] as (...rest: unknown[]) => unknown)(...args);
  }])) as unknown as WorkerArchive;
  return { archive: wrapped, calls, reads };
}

// ---- timers, umask and the rig ----

export interface FakeTimers extends Timers {
  /** The waits that were set, in order. */
  readonly delays: number[];
  /**
   * Run every timer that is set and not cancelled, once. With a delay, run only the timers that were set with it.
   * A timer that a callback sets runs at the next call.
   */
  fire(delayMs?: number): void;
  /** The number of timers that are set and not cancelled. */
  pending(): number;
}

export function fakeTimers(): FakeTimers {
  const set: Array<{ readonly fn: () => void; readonly ms: number; cancelled: boolean }> = [];
  const delays: number[] = [];
  return {
    delays,
    set: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      set.push(entry);
      delays.push(ms);
      return () => { entry.cancelled = true; };
    },
    fire: delayMs => {
      for (const entry of [...set]) {
        if (entry.cancelled || (delayMs !== undefined && entry.ms !== delayMs)) continue;
        entry.cancelled = true;
        entry.fn();
      }
    },
    pending: () => set.filter(entry => !entry.cancelled).length,
  };
}

export interface RigOptions {
  readonly format1?: boolean;
  readonly recordUsage?: false;
  readonly archive?: Partial<WorkerArchive>;
  readonly limits?: Partial<ScanLimits>;
  /** `false`: no record of a runner. The default is a project whose runner is Claude Code. */
  readonly runner?: false;
}

export interface Rig {
  readonly project: TestProject;
  readonly writer: RecordWriter;
  readonly tap: Tap;
  readonly timers: FakeTimers;
  /** The wall clock of the worker. A test moves it with `advance`. */
  readonly time: { now: number };
  /** Every request that reached the model child. */
  readonly requests: CuratorRequest[];
  /** The masks that the worker set, in order. */
  readonly umasks: number[];
  /** The path of the store file. */
  readonly dbPath: string;
  /** Queue the next model children. A run with no child queued gets an empty reply. */
  script(...behaviours: Behaviour[]): void;
  deps(over?: Partial<WorkerDeps>): WorkerDeps;
  run(over?: Partial<WorkerDeps>): Promise<ShellResult<WorkerOutcome>>;
  /** Run and unwrap the outcome. */
  go(over?: Partial<WorkerDeps>): Promise<WorkerOutcome>;
  advance(ms: number): void;
  /** The store, read with every item state, with the positions of the named sessions. */
  snapshot(sessions?: readonly SessionId[]): StoreSnapshot;
  raw<T>(run: (db: DatabaseSync) => T): T;
  /** The codes in the error log, in order. */
  errorCodes(): readonly string[];
  /** The text of the error log. */
  errorText(): string;
  /** Add sessions 1..count with `events` main-agent user events each. Returns their ids. */
  seed(count: number, events: number, label?: string): readonly SessionId[];
}

const ALL_STATES = ['candidate', 'active', 'deprecated', 'retired', 'promoted'] as const;

export function createRig(options: RigOptions = {}): Rig {
  const project = createTestProject();
  const writer = createRecordWriter(project.project);
  if (options.format1 === true) makeFormat1(project.curationDir, project.project.projectId);
  else closeStore(good(createStore(project.project, { deadline: LIMIT })));
  // The fake child starts no file, so the record names one that does not exist.
  if (options.runner !== false) {
    const record = encodeInstallRecord({ path: '/opt/tool/claude', dev: '1', ino: '1' });
    good(archive.writeAnchorSibling(project.project, INSTALL_RECORD_NAME, record));
  }
  const tap = tapArchive(options.archive);
  const timers = fakeTimers();
  const time = { now: T0 };
  const requests: CuratorRequest[] = [];
  const umasks: number[] = [];
  const queue: Behaviour[] = [];
  const dbPath = join(project.curationDir, 'curation.db');
  let tokens = 0;
  let suffixes = 0;

  const curator = (request: CuratorRequest): CuratorRun => {
    const allowed = request.checkLaunch();
    if (!allowed.ok) return { result: Promise.resolve(allowed), stop: stopped };
    requests.push(request);
    const scripted = queue.shift();
    const child = scripted !== undefined ? scripted(request) : {
      result: Promise.resolve(request.batch.mode === 'check' ? ok({ mode: 'check' as const, verdicts: new Map() }) : ok([])),
      stop: stopped,
    };
    const result = child.result.then(reply => {
      if (options.recordUsage !== false && allowed.value !== undefined && request.canRecord?.() !== false &&
          (reply.ok || reply.error.code !== 'CURATION_STALE')) {
        good(logCuratorCall(request.p, { at: allowed.value, code: 'ok', inputTokens: 0, outputTokens: 0 }, tap.archive));
      }
      return reply;
    });
    return { ...child, result };
  };
  const deps = (over: Partial<WorkerDeps> = {}): WorkerDeps => createWorkerDeps({
    archive: tap.archive, env: () => startEnv(project), now: () => time.now, clock: stoppedClock,
    busyMs: 500, timers, curator, git, stages: noStages, newToken: () => `token${(tokens += 1)}`.padEnd(24, 'x'),
    itemSuffix: () => (suffixes += 1).toString(36).padStart(12, '0'), nameSuffix: () => 'testsuffix', pid: 4242,
    setUmask: mask => {
      umasks.push(mask);
      return 0o022;
    },
    ...(options.limits === undefined ? {} : { limits: options.limits }), ...over,
  });
  const run = (over: Partial<WorkerDeps> = {}): Promise<ShellResult<WorkerOutcome>> => runWorker(deps(over));
  const errorText = (): string => {
    try {
      return readFileSync(join(project.curationDir, NAMES.errorLog), 'utf8');
    } catch {
      return '';
    }
  };
  return {
    project, writer, tap, timers, time, requests, umasks, dbPath,
    script: (...behaviours) => { queue.push(...behaviours); },
    deps, run,
    go: async over => good(await run(over)),
    advance: ms => { time.now += ms; },
    snapshot: (sessions = []) => {
      const store = good(openStore(project.project, { deadline: LIMIT }));
      try {
        return good(readSnapshot(store, { deadline: LIMIT, states: ALL_STATES, sessions }));
      } finally {
        closeStore(store);
      }
    },
    raw: fn => {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('PRAGMA foreign_keys = ON');
        return fn(db);
      } finally {
        db.close();
      }
    },
    errorCodes: () => errorText().split('\n').filter(line => line !== '').map(line => String(JSON.parse(line).code)),
    errorText,
    seed: (count, events, label = 'Remember the rule') => Array.from({ length: count }, (_, index) => {
      const id = sessionId(index + 1);
      writer.capture(id, Array.from({ length: events }, (__, seq) => `${label} number ${index + 1} of ${seq + 1}.`));
      return id;
    }),
  };
}

// ---- the fake `claude` ----

const FIXTURE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const NODE_DIR = dirname(process.execPath);
const NORMAL = { runMs: 12_000, killMs: 4_000 };

export interface FakeModel {
  /** The curator of a worker run that starts the fake `claude`. */
  readonly curator: (request: CuratorRequest) => CuratorRun;
  /** Set the next replies of the fake: the mode and, for `valid`, the model text. */
  set(config: Readonly<Record<string, unknown>>): void;
  /** What the fake saw in its last call, or undefined. */
  dump(): { readonly stdin: string; readonly argv: readonly string[] } | undefined;
}

function privateFolder(prefix: string): string {
  return realpathSync(mkdtempSync(join(homedir(), prefix)));
}

/** Install a fake `claude` for the project and give back the curator that runs it through the real model child. */
export function installFakeModel(rig: Rig, config: Readonly<Record<string, unknown>>, limits = NORMAL): FakeModel {
  const dir = privateFolder('tools-');
  const path = join(dir, 'claude');
  copyFileSync(FIXTURE, path);
  chmodSync(path, 0o755);
  writeFileSync(join(dir, 'mode.json'), JSON.stringify(config));
  const installed = install(rig.project.project, {
    archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock, nameSuffix: () => 'testsuffix',
    env: (): EnvMap => ({ PATH: dir }), cwd: () => homedir(),
  });
  if (!installed.ok) throw new Error(installed.error.code);
  const tmp = privateFolder('tmp-');
  const env = (): EnvMap => ({ PATH: `${NODE_DIR}:/usr/bin:/bin`, HOME: homedir(), USER: 'tester', LANG: 'C.UTF-8', TMPDIR: tmp });
  return {
    curator: request => runCurator(request, { archive: rig.tap.archive, env, limits }),
    set: next => writeFileSync(join(dir, 'mode.json'), JSON.stringify(next)),
    dump: () => {
      try {
        return JSON.parse(readFileSync(join(dir, 'dump.json'), 'utf8'));
      } catch {
        return undefined;
      }
    },
  };
}
