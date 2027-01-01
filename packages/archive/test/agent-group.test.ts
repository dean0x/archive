import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { err, parseAgentKey } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { fixtureBatch } from '../../../tests/helpers/capture-batch.js';
import { thread, writeRollout } from '../../../tests/helpers/codex-rollout.js';
import type { Rollout } from '../../../tests/helpers/codex-rollout.js';
import { runGit } from '../../../tests/helpers/git.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { readCache } from '../src/agents/cache.js';
import { coverAllAgents } from '../src/agents/decision.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_READERS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import { scanAgents } from '../src/agents/scan.js';
import type { ScanOptions, ScanReport } from '../src/agents/scan.js';
import { listSessions, readEvents } from '../src/api.js';
import { CAPTURE_HOLD_MS } from '../src/deadline.js';
import { install, uninstall } from '../src/install/install.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader, scanAllHeaders } from '../src/store/headers.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState } from '../src/store/state.js';
import { WRITE_STEPS, writeBatch, writeGroup } from '../src/store/writer.js';
import type { WriteStep } from '../src/store/writer.js';

/** A failure of the next flush to disk, once a test asks for it, and the count of the raises of the generation. */
const disk = vi.hoisted(() => ({ failNext: false, raises: 0 }));
vi.mock('../src/store/state.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/store/state.js')>();
  const raiseRecordGeneration: typeof actual.raiseRecordGeneration = (...args) => {
    disk.raises += 1;
    return actual.raiseRecordGeneration(...args);
  };
  return { ...actual, raiseRecordGeneration };
});
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const fsyncSync: typeof actual.fsyncSync = fd => {
    if (disk.failNext) {
      disk.failNext = false;
      throw new Error('invented flush failure');
    }
    actual.fsyncSync(fd);
  };
  return { ...actual, default: { ...actual, fsyncSync }, fsyncSync };
});

// The children run the built package: run `npm run build` first.
const groupChild = fileURLToPath(new URL('../../../tests/helpers/group-child.ts', import.meta.url));
const CODEX = unwrap(parseAgentKey('codex'));
const codex = AGENT_READERS.find(reader => reader.agent === 'codex') as AgentReader;
const TABLE = fixedTable('codex');
const NOW = Date.parse('2026-12-29T12:00:00.000Z');

let p: ProjectRef;
let codexHome: string;
let clock: number;

beforeEach(() => {
  p = unwrap(checkActiveProject(installedRoot(true)));
  runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
  unwrap(repairAtStart(p));
  codexHome = realpathSync(mkdtempSync(join(homedir(), 'codex-home-')));
  clock = NOW;
  disk.failNext = false;
  unwrap(install(p));
  unwrap(coverAllAgents(p, { table: TABLE, clock: () => NOW }));
});
afterEach(() => {
  rmSync(p.root, { recursive: true, force: true });
  rmSync(codexHome, { recursive: true, force: true });
});

const idOf = (n: number): SessionId => unwrap(sessionIdFor('reader', CODEX, thread(n)));
const promptsOf = (n: number): readonly string[] => [`Invented request ${n}.`, `Invented follow up ${n}.`];
/** Sessions 1 to `count`, the first one the newest, so the scan reads them in the order of their numbers. */
const written = (count: number, spec: (n: number) => Rollout = () => ({})): readonly number[] => {
  const numbers = Array.from({ length: count }, (_, i) => i + 1);
  for (const n of numbers) {
    const at = new Date(NOW + 3_600_000 - n * 1_000).toISOString();
    writeRollout(codexHome, thread(n), { cwd: p.root, at, prompts: promptsOf(n), ...spec(n) });
  }
  return numbers;
};
const options = (over: Partial<ScanOptions> = {}): ScanOptions => ({
  env: { HOME: homedir(), CODEX_HOME: codexHome }, runner: () => linearRunner, table: TABLE,
  now: () => (clock += 1_000), ...over,
});
const scan = async (over: Partial<ScanOptions> = {}): Promise<ScanReport> => unwrap(await scanAgents(p, options(over)));

const state = () => unwrap(readState(p));
const stored = (n: number): boolean => findHeader(p, idOf(n)).ok;
const texts = (n: number): string[] => unwrap(readEvents(p, idOf(n), { limit: 100 })).events.map(event => event.text);
const seqs = (n: number): number[] => unwrap(readEvents(p, idOf(n), { limit: 100 })).events.map(event => event.seq);
const listed = () => unwrap(listSessions(p, {})).sessions;
const states = (): string[] =>
  [...unwrap(readCache(p)).sessions.values()].map(entry => (entry.kind === 'ours' ? entry.state : entry.kind));

function expectWhole(numbers: readonly number[]): void {
  for (const n of numbers) {
    expect(seqs(n)).toEqual(promptsOf(n).map((_, i) => i + 1));
    expect(texts(n)).toEqual(promptsOf(n));
  }
  const captures = listed().map(session => session.capture_seq).toSorted((a, b) => a - b);
  expect(captures.length).toBe(numbers.length);
  expect(new Set(captures).size).toBe(numbers.length);
  expect(state().published).toBe(captures.at(-1));
  expect(states()).toEqual(numbers.map(() => 'done'));
}

/** The raises of the record generation: one for each write that changed the store. */
async function writes(over: Partial<ScanOptions> = {}): Promise<number> {
  const before = disk.raises;
  await scan(over);
  return disk.raises - before;
}

/** Each step of the scan as `<step> <session number>`. */
const recorded = (numbers: readonly number[]) => {
  const steps: string[] = [];
  const onStep = (step: WriteStep, id: SessionId): void => void steps.push(`${step} ${numbers.find(n => idOf(n) === id)}`);
  return { steps, onStep };
};

describe('the new sessions of a round', () => {
  it('are written in one group after the first one', async () => {
    const numbers = written(5);

    expect(await writes()).toBe(2);
    expectWhole(numbers);
  });

  it('are written in groups of at most 16', async () => {
    const numbers = written(19);

    expect(await writes()).toBe(3);
    expectWhole(numbers);
  });

  it('are written in groups of at most 4,000 events', async () => {
    written(6, () => ({ prompts: Array.from({ length: 900 }, (_, i) => `Invented line ${i}.`) }));

    // One alone, four of 900 events, one for the rest.
    expect(await writes()).toBe(3);
    expect(listed()).toHaveLength(6);
  });

  it('are written before a later session that is written alone, so the order of the scan stays', async () => {
    const at = (n: number): string => new Date(NOW + 3_600_000 - n * 1_000).toISOString();
    writeRollout(codexHome, thread(5), { cwd: p.root, at: at(5), prompts: promptsOf(5) });
    await scan();
    // Session 5 is stored and gets a third request, so it can not share a write.
    written(5, n => (n === 5 ? { prompts: [...promptsOf(5), 'Invented third request.'] } : {}));

    await scan();

    expect(texts(5)).toEqual([...promptsOf(5), 'Invented third request.']);
    const captures = [1, 2, 3, 4, 5].map(n => unwrap(findHeader(p, idOf(n))).capture_seq);
    expect(captures).toEqual(captures.toSorted((a, b) => a - b));
  });

  it('write a session before the one that comes from it is read', async () => {
    const numbers = written(4, n => (n === 4 ? { parent: thread(3) } : {}));
    const { steps, onStep } = recorded(numbers);

    await scan({ onStep });

    expect(steps.indexOf('index 3')).toBeGreaterThan(-1);
    expect(steps.indexOf('index 3')).toBeLessThan(steps.indexOf('tombstones 4'));
    expectWhole(numbers);
  });

  it('are read again alone where a member changed before the group write', async () => {
    written(4);
    let changed = false;
    const reader: AgentReader = {
      ...codex,
      source: (session, key) => {
        // Another writer stores the second session while its write waits.
        if (session.id === thread(4) && !changed) {
          changed = true;
          unwrap(writeBatch(p, fixtureBatch(idOf(2), 0, 1)));
        }
        return codex.source(session, key);
      },
    };

    await scan({ readers: [reader] });

    expect(changed).toBe(true);
    expect(texts(2)).toEqual(['turn 0', ...promptsOf(2)]);
    expect(states()).toEqual(['done', 'done', 'done', 'done']);
    expect([1, 3, 4].map(texts)).toEqual([1, 3, 4].map(promptsOf));
  });

  it('say that more is left where a member has to be read again and no runner is left', async () => {
    written(4);
    let changed = false;
    const reader: AgentReader = {
      ...codex,
      source: (session, key) => {
        if (session.id === thread(4) && !changed) {
          changed = true;
          unwrap(writeBatch(p, fixtureBatch(idOf(2), 0, 1)));
        }
        return codex.source(session, key);
      },
    };

    const report = await scan({ readers: [reader], runner: () => (changed ? undefined : linearRunner) });

    expect(states().filter(one => one === 'todo')).toHaveLength(1);
    expect(report.more).toBe(true);
  });

  it('go into the next write where the hold time is over', async () => {
    const numbers = written(5);
    let now = 0;
    const count = await writes({
      clock: () => now,
      onStep: (step, id) => {
        // Past the deadline of the hold in the group only, and back once that write is over.
        if (step === 'repair-tail' && id === idOf(2)) now += 60_000;
      },
    });

    expect(count).toBe(3);
    expectWhole(numbers);
  });

  it('are all stored, in several writes, where the plans of a group need more than the hold time', async () => {
    const numbers = written(17);
    let now = 0;

    // Each plan takes a tenth of the hold time.
    const count = await writes({
      clock: () => now,
      onStep: step => { if (step === 'tombstones') now += CAPTURE_HOLD_MS / 10; },
    });

    // The first one alone, then 16 that wait: five in each write and one in the last.
    expect(count).toBe(5);
    expectWhole(numbers);
  });

  it('are not stored where a flush of their group fails, and the next scan stores each one once', async () => {
    const numbers = written(5);
    const { steps, onStep } = recorded(numbers);

    const failed = await scanAgents(p, options({
      onStep: (step, id) => {
        onStep(step, id);
        if (step === 'append' && id === idOf(5)) disk.failNext = true;
      },
    }));

    expect(failed).toEqual(err('IO_ERROR'));
    expect(listed().map(session => session.session_id)).toEqual([idOf(1)]);
    expect(steps.filter(step => step.startsWith('source'))).toEqual(['source 1']);
    expect(states().toSorted()).toEqual(['done', 'next-wake', 'next-wake', 'next-wake', 'next-wake']);

    unwrap(repairAtStart(p));
    await scan();
    await scan();
    expectWhole(numbers);
  });

  it('count as not read where the consent ends before their write', async () => {
    written(4);
    const reader: AgentReader = {
      ...codex,
      source: (session, key) => {
        if (session.id === thread(4)) unwrap(uninstall(p));
        return codex.source(session, key);
      },
    };

    const done = await scanAgents(p, options({ readers: [reader] }));

    expect(done).toEqual(err('NOT_ACTIVE'));
    expect([1, 2, 3, 4].map(stored)).toEqual([true, false, false, false]);
    expect(states().toSorted()).toEqual(['todo', 'todo', 'todo', 'todo']);
  });

  it('are all written when the round ends early', async () => {
    written(6);
    let asked = 0;

    const report = await scan({ interrupted: () => ++asked > 8 });

    const count = listed().length;
    expect(report.limits).toContain('round');
    expect(count).toBeGreaterThan(1);
    expect(count).toBeLessThan(6);
    expect(report.added).toBe(2 * count);
    expect(states().filter(one => one === 'done')).toHaveLength(count);
  });

  it('end the round at its limit of files with each read session stored', async () => {
    written(6);

    const report = await scan({ limits: { files: 4 } });

    expect([report.more, listed().length, report.added]).toEqual([true, 4, 8]);
  });
});

describe('a kill during the writes of a round', () => {
  // The first session is written alone, the other three as one group.
  const NUMBERS = [1, 2, 3, 4];
  const CASES = WRITE_STEPS.flatMap(step => NUMBERS.map(count => [step, count] as const));

  it.each(CASES)('before the step %s number %i leaves a store that the next worker completes', async (step, count) => {
    written(4);

    const run = spawnWithStdin(
      process.execPath, ['--disable-warning=ExperimentalWarning', groupChild, codexHome, step, String(count)],
      { input: '', cwd: p.root },
    );

    expect(run).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
    // No session is listed before its events are all there.
    for (const session of listed()) {
      expect(session.capture_seq).toBeLessThanOrEqual(state().published);
      expect(unwrap(readEvents(p, session.session_id, { limit: 100 })).events).toHaveLength(2);
    }

    unwrap(repairAtStart(p));
    await scan();
    expectWhole(NUMBERS);
  });

  // The group holds the sessions 2 to 4, so its headers are the steps 2 to 4 of their name.
  it.each([['header', 2], ['header', 3], ['header', 4], ['publish', 2]] as const)(
    'before the step %s number %i gives no number twice to a writer that was alive before', async (step, count) => {
      written(4);

      const run = spawnWithStdin(
        process.execPath, ['--disable-warning=ExperimentalWarning', groupChild, codexHome, step, String(count)],
        { input: '', cwd: p.root },
      );
      expect(run).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
      // This process made its repair before the kill, and makes no new one.
      const later = [5, 6, 7].map(n => `00000000-0000-4000-8000-00000000000${n}` as SessionId);
      unwrap(writeBatch(p, fixtureBatch(later[0] as SessionId, 0, 2)));
      const group = unwrap(writeGroup(p, later.slice(1).map(id => ({ batch: fixtureBatch(id, 0, 2) }))));
      expect(group.failed).toBe(false);

      const numbers = unwrap(scanAllHeaders(p)).map(one => one.capture_seq).filter(number => number > 0);
      expect(new Set(numbers).size).toBe(numbers.length);
      expect(listed().length).toBeGreaterThanOrEqual(4);

      unwrap(repairAtStart(p));
      await scan();
      for (const n of NUMBERS) expect(texts(n)).toEqual(promptsOf(n));
      const captures = listed().map(session => session.capture_seq);
      expect([captures.length, new Set(captures).size]).toEqual([7, 7]);
    },
  );
});
