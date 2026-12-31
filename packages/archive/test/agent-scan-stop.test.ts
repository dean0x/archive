import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES, parseAgentKey } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { thread, writeRollout } from '../../../tests/helpers/codex-rollout.js';
import type { Rollout } from '../../../tests/helpers/codex-rollout.js';
import { runGit } from '../../../tests/helpers/git.js';
import { eventsFileText } from '../../../tests/helpers/session-capture.js';
import { runWorker, testSourceRoot, workerEnv } from '../../../tests/helpers/worker-fixture.js';
import { readCache, writeCache } from '../src/agents/cache.js';
import { coverAllAgents } from '../src/agents/decision.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_READERS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import { MAX_GIT_TRIES, scanAgents } from '../src/agents/scan.js';
import { raiseWake } from '../src/agents/wake.js';
import type { SpawnFunction } from '../src/capture/spawn.js';
import type { WorkerOptions } from '../src/capture/worker.js';
import { storePath } from '../src/guards.js';
import { install, uninstall } from '../src/install/install.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { AGENTS_CACHE_PATH, AGENTS_PATH } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

const CODEX = unwrap(parseAgentKey('codex'));
const codex = AGENT_READERS.find(reader => reader.agent === 'codex') as AgentReader;
const TABLE = fixedTable('codex');
const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const AFTER = '2026-12-29T13:00:00.000Z';
const ENTRY = '/invented/bin/archive.js';

let p: ProjectRef;
let codexHome: string;
let clock: number;

beforeEach(() => {
  p = unwrap(checkActiveProject(installedRoot(true)));
  runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
  unwrap(repairAtStart(p));
  testSourceRoot();
  codexHome = realpathSync(mkdtempSync(join(homedir(), 'codex-home-')));
  clock = NOW;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(p.root, { recursive: true, force: true });
  rmSync(codexHome, { recursive: true, force: true });
});

const idOf = (n: number): SessionId => unwrap(sessionIdFor('reader', CODEX, thread(n)));
const stored = (...numbers: readonly number[]): boolean[] => numbers.map(n => findHeader(p, idOf(n)).ok);
const mine = (n: number, spec: Rollout = {}): string => writeRollout(codexHome, thread(n), { cwd: p.root, at: AFTER, ...spec });
/** As `init` does it: each session of the agent joins. */
const init = (): void => {
  unwrap(install(p));
  unwrap(coverAllAgents(p, { table: TABLE, clock: () => NOW }));
};
const sleep = (ms: number): Promise<void> => {
  clock += ms;
  return Promise.resolve();
};
const env = (): NodeJS.ProcessEnv => ({ ...workerEnv(p), [NAMES.startReasonEnv]: 'hook', CODEX_HOME: codexHome });
const worked = (over: Partial<WorkerOptions> = {}) =>
  runWorker(p, { table: TABLE, now: () => clock, sleep, pid: { clock: () => clock }, ...over }, env());
const content = (name: string): string | null => {
  const path = storePath(p, name);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
};

/** Codex, with a list of each call that reads a session, and a step before it. */
function watched(step: (call: string) => void = () => undefined) {
  const calls: string[] = [];
  const note = (call: string): void => {
    calls.push(call);
    step(call);
  };
  const reader: AgentReader = {
    ...codex,
    list: (places, limits) => {
      note('list');
      return codex.list(places, limits);
    },
    head: (session, key) => {
      note('head');
      return codex.head(session, key);
    },
    source: (session, key) => {
      note('source');
      return codex.source(session, key);
    },
  };
  return { calls, readers: [reader] };
}

function spawned() {
  const calls: (readonly string[])[] = [];
  const spawn: SpawnFunction = (_command, args) => {
    calls.push(args);
    return { on: () => undefined, unref: () => undefined } as unknown as ReturnType<SpawnFunction>;
  };
  return { calls, spawn };
}

/** One full pass of a scan. Its stamp starts the next one, so each call may try a session again. */
const pass = async (readers: readonly AgentReader[]) => unwrap(await scanAgents(p, {
  env: { HOME: homedir(), CODEX_HOME: codexHome }, runner: () => linearRunner, table: TABLE, readers,
  now: () => (clock += 1_000),
}));
const passes = async (count: number, readers: readonly AgentReader[]): Promise<void> => {
  for (let index = 0; index < count; index += 1) await pass(readers);
};

describe('a session that failed in each of its tries', () => {
  const heads = (calls: readonly string[]): number => calls.filter(call => call === 'head').length;
  const BROKEN = {
    'a packed file that does not unpack': {
      zst: true,
      breaks: (path: string): void => writeFileSync(path, 'Invented bytes that are no packed file.'),
      repairs: (): void => void mine(1, { zst: true }),
    },
    'a file that can not be opened, and is then written again': {
      zst: false,
      breaks: (path: string): void => chmodSync(path, 0o000),
      repairs: (path: string): void => {
        rmSync(path);
        mine(1, { prompts: ['Invented request after the repair.'] });
      },
    },
    'a file that can not be opened, and then gets its mode back': {
      zst: false,
      breaks: (path: string): void => chmodSync(path, 0o000),
      repairs: (path: string): void => chmodSync(path, 0o600),
    },
  } as const;

  it.each(Object.keys(BROKEN) as (keyof typeof BROKEN)[])('is not tried again with no change, and is read after its repair: %s', async name => {
    const { zst, breaks, repairs } = BROKEN[name];
    init();
    const path = mine(1, { zst });
    breaks(path);
    const { calls, readers } = watched();
    await passes(MAX_GIT_TRIES + 2, readers);
    const before = { tries: heads(calls), stored: stored(1) };

    repairs(path);
    await pass(readers);

    expect({ before, after: stored(1) }).toEqual({ before: { tries: MAX_GIT_TRIES, stored: [false] }, after: [true] });
  });

  it('gets the same number of tries after a change that does not repair it', async () => {
    init();
    const path = mine(1, { zst: true });
    writeFileSync(path, 'Invented bytes that are no packed file.');
    const { calls, readers } = watched();
    await passes(MAX_GIT_TRIES, readers);

    writeFileSync(path, 'Other invented bytes that are no packed file either.');
    await passes(MAX_GIT_TRIES + 2, readers);

    expect(heads(calls)).toBe(2 * MAX_GIT_TRIES);
  });

  it('that waits for Git is not tried again with no change, and also with no digest of an older build', async () => {
    init();
    mine(1);
    const { calls, readers } = watched();
    await pass(readers);
    const [key] = unwrap(readCache(p)).sessions.keys();
    // The try of this entry was in an earlier pass, and it has no digest.
    const open = { kind: 'open', tries: MAX_GIT_TRIES, pass: new Date(NOW - 1).toISOString() } as const;
    unwrap(writeCache(p, { sessions: new Map([[key as string, open]]), folders: [], stamp: null, listed: new Set([key as string]) }));
    calls.length = 0;

    await passes(3, readers);

    expect(heads(calls)).toBe(0);
  });
});

describe('after `uninstall`', () => {
  it.each(['with no decision file', 'after `init`'])('a worker reads and writes nothing, and starts no next one, %s', async state => {
    if (state === 'after `init`') init();
    mine(1);
    mine(2);
    const decision = content(AGENTS_PATH);
    unwrap(uninstall(p));
    unwrap(raiseWake(p));
    const { calls, readers } = watched();
    const next = spawned();

    unwrap(await worked({ readers, entry: ENTRY, spawn: next.spawn, scanLimits: { files: 1 }, maxRounds: 1 }));

    expect({ calls, stored: stored(1, 2), decision: content(AGENTS_PATH), cache: content(AGENTS_CACHE_PATH), next: next.calls })
      .toEqual({ calls: [], stored: [false, false], decision, cache: null, next: [] });
  });

  it('the worker that writes the decision file asks for the record under the lock', async () => {
    mine(1);

    // The worker asks the time for this file under the lock, directly before it writes it.
    unwrap(await worked({ now: () => {
      unwrap(uninstall(p));
      return clock;
    } }));

    expect([content(AGENTS_PATH), stored(1)]).toEqual([null, [false]]);
  });

  it('during the check of the sessions, no next one is opened', async () => {
    init();
    mine(1);
    mine(2);
    const { calls, readers } = watched(call => {
      if (call === 'head') unwrap(uninstall(p));
    });

    const done = await worked({ readers });

    expect({ done: done.ok ? 'ok' : done.error.code, calls, stored: stored(1, 2) })
      .toEqual({ done: 'NOT_ACTIVE', calls: ['list', 'head'], stored: [false, false] });
  });

  it('between two sessions, the next one is not stored and the worker ends', async () => {
    init();
    mine(1);
    mine(2);
    const { calls, readers } = watched();
    const next = spawned();
    let cache: string | null = null;

    const done = await worked({ readers, entry: ENTRY, spawn: next.spawn, pause: point => {
      if (point !== 'published' || cache !== null) return;
      cache = content(AGENTS_CACHE_PATH);
      unwrap(uninstall(p));
    } });

    expect({
      done: done.ok ? 'ok' : done.error.code, read: calls.filter(call => call === 'source').length,
      stored: stored(1, 2).filter(Boolean).length, kept: content(AGENTS_CACHE_PATH) === cache, next: next.calls,
    }).toEqual({ done: 'NOT_ACTIVE', read: 1, stored: 1, kept: true, next: [] });
  });

  it('after the last round, no next worker starts', async () => {
    init();
    mine(1);
    mine(2);
    const next = spawned();

    unwrap(await worked({
      entry: ENTRY, spawn: next.spawn, scanLimits: { files: 1 }, maxRounds: 1,
      between: point => {
        if (point === 'after-pid-release') unwrap(uninstall(p));
      },
    }));

    expect([stored(1, 2).filter(Boolean).length, next.calls]).toEqual([1, []]);
  });

  it('a later `init` stores the rest, with no lost and no double row', async () => {
    init();
    const prompts = Array.from({ length: 1_500 }, (_, index) => `Invented request ${index}.`);
    mine(1, { prompts });
    mine(2, { at: '2026-12-29T12:30:00.000Z' });
    let stopped = false;

    await worked({ pause: point => {
      if (point !== 'published' || stopped) return;
      stopped = true;
      unwrap(uninstall(p));
    } });
    const rows = (): string[] => eventsFileText(p, idOf(1)).match(/Invented request \d+\./gu) ?? [];
    const before = { rows: rows().length, other: stored(2) };
    init();
    clock += 3_600_000;
    unwrap(await worked());

    expect({ before, after: rows(), other: stored(2) }).toEqual({
      before: { rows: expect.any(Number), other: [false] }, after: prompts, other: [true],
    });
    expect([before.rows > 0, before.rows < prompts.length]).toEqual([true, true]);
  });
});
