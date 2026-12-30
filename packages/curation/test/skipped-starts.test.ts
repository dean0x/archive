import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, ok } from '@internal/contract';
import { countSkippedStart } from '@internal/archive';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CURATION_HOOK_BUDGET_MS, createCurationHandlers } from '../src/shell/hooks.js';
import type { HookArchive } from '../src/shell/hooks.js';
import { HINT_FILE } from '../src/core/hook-files.js';
import { hookFs, systemError } from './fixtures/fs-spy.js';
import { LOADED_TEXT, T0, hookArchive, makeRig, setPublished, writeIndex } from './fixtures/hook-rig.js';
import type { Rig } from './fixtures/hook-rig.js';
import { createTestProject } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';
import { createRig } from './fixtures/worker-rig.js';

// The count of the starts of the lesson worker that a hook drops because it has no time left.

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

const archiveFolder = (project: TestProject): string => join(project.root, NAMES.dataDir, NAMES.archiveDir);
const countFile = (project: TestProject): string => join(archiveFolder(project), NAMES.skippedStarts);
const countOf = (project: TestProject): number =>
  (existsSync(countFile(project)) ? (JSON.parse(readFileSync(countFile(project), 'utf8')) as { count: number }).count : 0);

interface Timed {
  readonly rig: Rig;
  readonly counted: () => number;
}

/** A project with notes and published work, whose archive calls take time on the monotonic clock of the rig. */
function timed(
  cost: { record?: number; hint?: number; cursor?: number }, over: Partial<HookArchive> = {},
): Timed {
  const project = createTestProject();
  let calls = 0;
  const holder: { rig?: Rig } = {};
  const spend = (ms = 0): void => { if (holder.rig !== undefined) holder.rig.time.monoMs += ms; };
  const rig = makeRig({
    project,
    archive: {
      ...hookArchive,
      readAnchorSibling: (p, name) => { spend(cost.record); return hookArchive.readAnchorSibling(p, name); },
      guardPath: (p, rel, mode) => {
        if (rel.endsWith(HINT_FILE)) spend(cost.hint);
        return hookArchive.guardPath(p, rel, mode);
      },
      currentCursor: p => { spend(cost.cursor); return hookArchive.currentCursor(p); },
      countSkippedStart: p => { calls += 1; return hookArchive.countSkippedStart(p); },
      ...over,
    },
  });
  holder.rig = rig;
  writeIndex(project);
  setPublished(project, 9);
  return { rig, counted: () => calls };
}

const LATE = { record: CURATION_HOOK_BUDGET_MS };
const start = (rig: Rig) => rig.call('SessionStart', { source: 'startup' });

describe('a start that the deadline drops', () => {
  it.each([
    ['before the start is looked at', LATE],
    ['after the hint is read', { hint: 100 }],
    ['after the event asks for a start', { cursor: 100 }],
  ])('is counted %s', (_name, cost) => {
    const { rig } = timed(cost);

    rig.call('Stop');
    expect(countOf(rig.project)).toBe(1);
    rig.call('Stop');

    expect(countOf(rig.project)).toBe(2);
    expect(rig.launches).toEqual([]);
  });

  it('is not counted for a hook that is in time, which does nothing more', () => {
    const { rig, counted } = timed({});

    start(rig);

    expect([rig.launches.length, counted(), existsSync(countFile(rig.project))]).toEqual([1, 0, false]);
  });

  it.each([0, -1])('is not counted for a budget of %d from the caller', budgetMs => {
    const { rig, counted } = timed(LATE);

    rig.call('SessionStart', { source: 'startup', budgetMs });

    expect(counted()).toBe(0);
  });

  it('is not counted in read-only mode', () => {
    const { rig, counted } = timed(LATE);
    const [handler] = createCurationHandlers(rig.deps);

    void handler?.('SessionStart', { source: 'startup' } as never, rig.project.project, 100, 'read-only');

    expect(counted()).toBe(0);
  });

  it('is not counted for a start that the hint window refuses', () => {
    const { rig, counted } = timed({ cursor: 100 });
    rig.call('SessionEnd');
    const after = counted();
    const fresh = makeRig({ project: rig.project });
    fresh.time.wallMs = T0 + 1;
    fresh.call('SessionEnd');
    expect(fresh.launches).toHaveLength(1);

    rig.time.wallMs = T0 + 2;
    rig.call('SessionEnd');

    expect(counted()).toBe(after);
  });

  it('is not counted for a start that the rules refuse', () => {
    const { rig, counted } = timed({ cursor: 100 });
    setPublished(rig.project, 0);

    rig.call('Stop');

    expect([counted(), rig.launches]).toEqual([0, []]);
  });
});

type Fault = (project: TestProject) => void | Promise<void>;

/** Each makes the real write of the count fail. */
const FAULTS: readonly (readonly [string, Fault])[] = [
  ['the folder is missing', project => rmSync(archiveFolder(project), { recursive: true, force: true })],
  ['the folder is read-only', project => chmodSync(archiveFolder(project), 0o500)],
  ['the file is damaged', project => writeFileSync(countFile(project), '{"v":1,', { mode: 0o600 })],
  ['a folder stands in place of the file', project => mkdirSync(countFile(project), { mode: 0o700 })],
  ['a pipe stands in place of the file', project => { execFileSync('mkfifo', ['-m', '600', countFile(project)]); }],
  ['a link stands in place of the file', project => {
    writeFileSync(join(project.root, 'elsewhere'), 'kept', { mode: 0o600 });
    symlinkSync(join(project.root, 'elsewhere'), countFile(project));
  }],
  ['the disk is full when the new file is made', () => {
    hookFs('openSync', ([path]) => { if (String(path).includes(NAMES.skippedStarts)) throw systemError('ENOSPC'); });
  }],
  ['the disk is full when the new file is put in place', () => {
    hookFs('renameSync', ([, to]) => { if (String(to).includes(NAMES.skippedStarts)) throw systemError('ENOSPC'); });
  }],
];

describe('a fault of the write of the count', () => {
  const answers = (rig: Rig) => [rig.call('SessionStart', { source: 'startup' }), rig.call('Stop'), rig.launches];
  const good = [ok({ additionalContext: LOADED_TEXT }), ok({}), []];

  it('changes nothing for a hook with a good count', () => {
    const { rig } = timed(LATE);

    expect(answers(rig)).toEqual(good);
    expect(countOf(rig.project)).toBe(2);
  });

  it.each(FAULTS)('gives the hook the same answer when %s', async (_name, fault) => {
    const { rig } = timed(LATE);
    await fault(rig.project);
    const startedMs = performance.now();

    const found = answers(rig);
    const tookMs = performance.now() - startedMs;
    // The fault is real: the same write, asked for on its own, fails.
    const direct = countSkippedStart(rig.project.project);

    if (existsSync(archiveFolder(rig.project))) chmodSync(archiveFolder(rig.project), 0o700);
    expect(found).toEqual(good);
    expect(direct.ok).toBe(false);
    expect(tookMs).toBeLessThan(2_000);
    expect(existsSync(archiveFolder(rig.project))
      ? readdirSync(archiveFolder(rig.project)).filter(name => name.includes(NAMES.skippedStarts) && name !== NAMES.skippedStarts)
      : []).toEqual([]);
  });

  it('gives the hook the same answer when the count throws', () => {
    const { rig } = timed(LATE, { countSkippedStart: () => { throw new Error('invented'); } });

    expect(answers(rig)).toEqual(good);
  });

  it('does not wait for a lock that another process holds: the count takes none', async () => {
    const { rig } = timed(LATE);
    const childPath = fileURLToPath(new URL('../../../tests/helpers/lock-child.ts', import.meta.url));
    const child = spawn(process.execPath, [childPath, 'hold-main'], { cwd: rig.project.root, stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = new Promise<number | null>(done => child.once('close', done));
    await new Promise<void>((done, fail) => {
      child.stdout.once('data', () => done());
      child.once('close', code => fail(new Error(`The lock holder ended with ${code}`)));
    });
    const startedMs = performance.now();

    const found = answers(rig);
    const tookMs = performance.now() - startedMs;

    writeFileSync(join(rig.project.root, 'release-lock-fixture'), '');
    expect(await closed).toBe(0);
    expect([found, countOf(rig.project)]).toEqual([good, 2]);
    expect(tookMs).toBeLessThan(2_000);
  });

  it('gives an error and no crash when the system refuses each byte of the file, as a full disk does', () => {
    const project = createTestProject();
    mkdirSync(archiveFolder(project), { recursive: true, mode: 0o700 });
    const tools = realpathSync(mkdtempSync(join(homedir(), 'limit-')));
    const limited = join(tools, 'no-file-size.sh');
    writeFileSync(limited, '#!/bin/sh\ntrap \'\' XFSZ\nulimit -f 0\nexec "$@"\n', { mode: 0o755 });
    const script = join(tools, 'count.mjs');
    const dist = new URL('../../archive/dist/', import.meta.url).href;
    writeFileSync(script, [
      `const { checkActiveProject } = await import(${JSON.stringify(`${dist}project.js`)});`,
      `const { countSkippedStart } = await import(${JSON.stringify(`${dist}hook-misses.js`)});`,
      'const project = checkActiveProject(process.argv[2]);',
      'process.stdout.write(JSON.stringify(project.ok ? countSkippedStart(project.value) : project));',
    ].join('\n'));

    const run = spawnSync(limited, [process.execPath, script, project.root], { encoding: 'utf8' });

    expect([run.status, run.signal, JSON.parse(run.stdout)]).toEqual([0, null, { ok: false, error: expect.anything() }]);
    expect(readdirSync(archiveFolder(project)).filter(name => name.includes(NAMES.skippedStarts))).toEqual([]);
  });
});

describe('the count and the worker', () => {
  it('is removed by a worker that starts', async () => {
    const rig = createRig();
    expect(countSkippedStart(rig.project.project).ok).toBe(true);

    await rig.go();

    expect(existsSync(countFile(rig.project))).toBe(false);
  });

  it('stays when the start is refused by the checks of the project', async () => {
    const rig = createRig();
    expect(countSkippedStart(rig.project.project).ok).toBe(true);

    await rig.run({ env: () => ({}) });

    expect(countOf(rig.project)).toBe(1);
  });
});

describe('the time of one count', () => {
  const RUNS = 200;

  it('is measured over 200 writes in one project', () => {
    const project = createTestProject();
    mkdirSync(archiveFolder(project), { recursive: true, mode: 0o700 });
    const times = Array.from({ length: RUNS }, () => {
      const startedMs = performance.now();
      countSkippedStart(project.project);
      return performance.now() - startedMs;
    }).sort((a, b) => a - b);
    const [median, highest] = [times[RUNS / 2] ?? 0, times[RUNS - 1] ?? 0];

    console.info(`one count of a skipped start: median ${median.toFixed(3)} ms, highest ${highest.toFixed(3)} ms`);
    expect(countOf(project)).toBe(RUNS);
    expect(median).toBeLessThan(100);
  });
});
