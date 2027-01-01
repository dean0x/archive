import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err, ok } from '@internal/contract';
import type { ErrorCode, FeedbackInput, SessionId } from '@internal/contract';
import { describe, expect, it, vi } from 'vitest';
import { DEVFLOW_CONFIG_FILE, DEVFLOW_DIR } from '../src/core/devflow-config.js';
import { DAILY_TOKEN_LIMIT, FULL_PACK_TOKEN_ESTIMATE as FULL, estimateCallTokens } from '../src/core/daily-budget.js';
import type { PackedBatch } from '../src/core/curator-io.js';
import { INDEX_FILE } from '../src/core/hook-files.js';
import { CONTEXT_FRAME } from '../src/core/render.js';
import { parseItemId } from '../src/core/schema.js';
import type { CuratorDelta, ItemId } from '../src/core/schema.js';
import { claimStore } from '../src/shell/claims.js';
import { curatorNotice } from '../src/shell/call-history.js';
import { pinCommand } from '../src/shell/commands.js';
import { closeStore, openStore } from '../src/shell/db.js';
import { doctor } from '../src/shell/doctor.js';
import { runCommand } from '../src/shell/cli.js';
import { logCuratorCall, readCuratorCalls } from '../src/shell/errlog.js';
import { git } from '../src/shell/git.js';
import { archive, noStages } from '../src/shell/ports.js';
import { realTimers } from '../src/shell/spawn.js';
import type { CuratorRequest } from '../src/shell/spawn.js';
import { commitPlan } from '../src/shell/store.js';
import type { CommitPlan, ItemWrite } from '../src/shell/store.js';
import { DEFAULT_SCAN_LIMITS, deliverArchive, scanArchive } from '../src/shell/worker-scan.js';
import { MAX_PURGE_POLLS, PURGE_POLL_MS, WATCHDOG_MS, createWorkerDeps, runWorkerProcess, stopOnSigterm } from '../src/shell/worker.js';
import type { WorkerArchive } from '../src/shell/worker.js';
import { stoppedClock } from './fixtures/busy.js';
import { itemId, put, ruleItem } from './fixtures/curation-store.js';
import { useHomeTrap } from './fixtures/env.js';
import { makeRig as makeHookRig } from './fixtures/hook-rig.js';
import { agentId, sessionId } from './fixtures/real-archive.js';
import type { SideFacts } from './fixtures/real-archive.js';
import {
  DAY, HOUR, LIMIT, MINUTE, SUBAGENT, T0, addLesson, answer, applied, cite, contradicted, createRig, fail, failArchive, good,
  hang, installFakeModel, sentSessions, startEnv, stopper, userCitations,
} from './fixtures/worker-rig.js';
import type { Behaviour, Rig } from './fixtures/worker-rig.js';

useHomeTrap();

const STAMP_WINDOW = 31 * MINUTE;

it.each([undefined, 1, 2])('rebuilds a notes index with version %s without a model call', async v => {
  const rig = createRig();
  storeWrites(rig, { items: [put('window', 'lesson', 'Open the window.')] });
  const path = join(rig.project.curationDir, INDEX_FILE);
  if (v !== undefined) {
    writeFileSync(path, JSON.stringify({
      v, project: rig.project.project.projectId, generation: 1, revision: 1, text: `${CONTEXT_FRAME}lesson: Earlier line`,
      ...(v === 2 ? { items: [{ id: itemId('old'), title: 'Old title', body: 'Old body', why: 'Old reason' }] } : {}),
    }), { mode: 0o600 });
  }
  await rig.go();
  expect(rig.requests).toHaveLength(0);
  expect(existsSync(path) && JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ v: 3, items: [{ title: 'Title window' }] });
});

function rows(rig: Rig, text: string, ...params: Array<string | number>): Array<Record<string, unknown>> {
  return rig.raw(db => db.prepare(text).all(...params));
}

const countOf = (rig: Rig, table: string): number => Number(rows(rig, `SELECT count(*) AS n FROM ${table}`)[0]?.n);

/** The claim that a worker of another process holds, with no slot. */
function holdClaim(rig: Rig, nowMs: number): void {
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(claimStore(store, { nowMs, pid: 99, generation: 1, reserveSlot: false, newToken: () => 'othertoken'.padEnd(24, 'x') }, LIMIT));
  } finally {
    closeStore(store);
  }
}

/** Run once with two sessions of three events and a model that adds one lesson that cites both sessions. */
async function withLesson(rig: Rig): Promise<{ readonly ids: readonly SessionId[]; readonly itemId: ItemId }> {
  const ids = rig.seed(2, 3);
  rig.script(answer(() => [addLesson([cite(ids[0]!, 1), cite(ids[1]!, 1)])]));
  await rig.go();
  const [item] = rig.snapshot().items;
  if (item === undefined) throw new Error('The first run stored no item');
  return { ids, itemId: item.id };
}

function seedDevflow(root: string, text: string): string {
  const dir = join(root, DEVFLOW_DIR);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  const path = join(dir, DEVFLOW_CONFIG_FILE);
  writeFileSync(path, text);
  chmodSync(path, 0o644);
  return path;
}

const positions = (rig: Rig, ids: readonly SessionId[]): Array<readonly [number, number, number]> =>
  rig.snapshot(ids).sessions.map(({ scanSeq, deliverSeq, userEvents }) => [scanSeq, deliverSeq, userEvents] as const);

const deliveryCursor = (rig: Rig): number | undefined => rig.snapshot().cursors.get('delivery');

describe('TP-59 either failed project check stops the worker before a claim', () => {
  it('stops on a failed project check with no claim, no archive read and no model call', async () => {
    const rig = createRig({ archive: { checkActiveProject: () => err('UNTRUSTED_FILE') } });
    rig.seed(2, 3);

    const result = await rig.run();

    expect(result).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(countOf(rig, 'claims')).toBe(0);
    expect(countOf(rig, 'slots')).toBe(0);
    expect(rig.tap.calls.listRecentSessions).toBe(0);
    expect(rig.requests).toHaveLength(0);
  });

  it('stops on a failed settings folder check with no claim, no archive read and no model call', async () => {
    const rig = createRig({ archive: { checkClaudeDir: () => err('UNTRUSTED_FILE') } });
    rig.seed(2, 3);

    const result = await rig.run();

    expect(result).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(rig.tap.calls.checkClaudeDir).toBe(1);
    expect(countOf(rig, 'claims')).toBe(0);
    expect(rig.tap.calls.listRecentSessions).toBe(0);
    expect(rig.requests).toHaveLength(0);
  });

  it('runs both checks before it opens the store, in the order of the contract', async () => {
    const rig = createRig();
    rig.seed(2, 3);

    await rig.go();

    expect(rig.tap.calls.checkActiveProject).toBe(1);
    expect(rig.tap.calls.checkClaudeDir).toBe(1);
  });

  it('does nothing without CLAUDE_PROJECT_DIR', async () => {
    const rig = createRig();
    rig.seed(2, 3);

    const result = await rig.run({ env: () => ({}) });

    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_A_PROJECT' } });
    expect(countOf(rig, 'claims')).toBe(0);
    expect(rig.tap.calls.checkActiveProject).toBe(0);
  });

  it('does nothing for a project with no anchor', async () => {
    const rig = createRig({ archive: { checkActiveProject: () => err('NO_ANCHOR') } });
    rig.seed(2, 3);

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'idle', reason: 'no-anchor' });
    expect(countOf(rig, 'claims')).toBe(0);
    expect(rig.tap.calls.listRecentSessions).toBe(0);
    expect(rig.requests).toHaveLength(0);
  });
});

describe('worker commits during archive changes', () => {
  it('commits a stand-alone model result while another connection holds the archive main lock', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const lock = new DatabaseSync(join(rig.project.project.storeDir, NAMES.archiveDir, NAMES.lock));
    try {
      rig.script(request => {
        lock.exec('BEGIN EXCLUSIVE');
        return { result: Promise.resolve(ok([addLesson(userCitations(request, 2))])), stop: async () => ok(undefined) };
      });
      expect(await rig.go()).toMatchObject({ status: 'committed' });
      expect(rig.snapshot().items).toHaveLength(1);
    } finally {
      lock.close();
    }
  });

  it('does not commit a stand-alone model result after the store becomes managed', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const path = join(rig.project.root, NAMES.dataDir, NAMES.project);
    rig.script(request => {
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), managed: true }));
      return { result: Promise.resolve(ok([addLesson(userCitations(request, 2))])), stop: async () => ok(undefined) };
    });
    await rig.go();
    expect(rig.requests).toHaveLength(1);
    expect(rig.snapshot().items).toHaveLength(0);
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'no-consent' });
    expect(rig.requests).toHaveLength(1);
  });

  it('does not start a model when the file changes between the progress commit and dispatch', async () => {
    const rig = createRig();
    const sessions = rig.seed(2, 3);
    const path = join(rig.project.root, 'fixture-consent.json');
    const put = (id: string, state = 'on') => writeFileSync(path, JSON.stringify({
      v: 1, all: true, bundle: '1.0.0', projects: { [join(rig.project.root, NAMES.gitDir)]: { id, state, at: '2000-01-01T00:00:00.000Z' } },
    }), { mode: 0o600 });
    put('a'.repeat(32));
    const base = rig.tap.archive;
    const result = await rig.go({
      env: () => ({ ...startEnv(rig.project), [NAMES.consentFileEnv]: path }),
      archive: { ...base, readEvents: (p, id, read) => {
        const eventPage = base.readEvents(p, id, read);
        if (rig.snapshot(sessions).sessions.some(session => session.scanSeq > 0)) {
          put('a'.repeat(32), 'off');
          put('b'.repeat(32));
        }
        return eventPage;
      } },
    });
    expect(result).toMatchObject({ status: 'stale' });
    expect(rig.requests).toHaveLength(0);
  });
});

describe('the worker runs only from the start of a hook', () => {
  it('does nothing when the internal marker is missing or is not 1', async () => {
    for (const marker of [undefined, '', '0', 'true']) {
      const rig = createRig();
      rig.seed(2, 3);

      const result = await rig.run({ env: () => ({ ...startEnv(rig.project), [NAMES.internalEnv]: marker }) });

      expect(result, `marker ${String(marker)}`).toMatchObject({ ok: false, error: { code: 'NOT_ACTIVE' } });
      expect(rig.tap.calls.checkActiveProject).toBe(0);
      expect(countOf(rig, 'claims')).toBe(0);
      expect(rig.requests).toHaveLength(0);
    }
  });

  it('does nothing when the root of the start differs from the root of the project', async () => {
    const rig = createRig();
    rig.seed(2, 3);

    const result = await rig.run({ env: () => ({ ...startEnv(rig.project), [NAMES.projectRootEnv]: join(rig.project.root, 'other') }) });

    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_ACTIVE' } });
    expect(rig.tap.calls.checkClaudeDir).toBe(0);
    expect(countOf(rig, 'claims')).toBe(0);
    expect(rig.requests).toHaveLength(0);
  });

  it('does nothing when the root of the start is missing or is not an absolute path', async () => {
    for (const root of [undefined, '', 'relative/root']) {
      const rig = createRig();
      rig.seed(2, 3);

      const result = await rig.run({ env: () => ({ ...startEnv(rig.project), [NAMES.projectRootEnv]: root }) });

      expect(result, `root ${String(root)}`).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
      expect(rig.tap.calls.checkActiveProject).toBe(0);
      expect(countOf(rig, 'claims')).toBe(0);
      expect(rig.requests).toHaveLength(0);
    }
  });

  it('runs the model step with the environment that the hook builds for its worker', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const hook = makeHookRig({ project: rig.project });
    hook.call('SessionEnd');
    const launched = hook.launches[0];
    if (launched === undefined) throw new Error('The hook started no worker');

    await rig.go({ env: () => launched.env });

    expect(rig.requests).toHaveLength(1);
  });
});

describe('the deps of a production run', () => {
  it('wire the real archive, the real timers and the 300-second watchdog unless a test replaces them', () => {
    const deps = createWorkerDeps();

    // The call for the project folders keeps its answer for the run.
    expect(deps.archive).toEqual({ ...archive, projectFolders: expect.any(Function) });
    expect(deps.timers).toBe(realTimers);
    expect(deps.stages).toBe(noStages);
    expect(deps.pid).toBe(process.pid);
    expect(deps.watchdogMs ?? WATCHDOG_MS).toBe(300_000);
    expect(createWorkerDeps({ pid: 7 }).pid).toBe(7);
  });

  it('give new item IDs a 12-character hex suffix that differs between calls', () => {
    const deps = createWorkerDeps();
    const first = deps.itemSuffix();

    expect(first).toMatch(/^[0-9a-f]{12}$/u);
    expect(deps.itemSuffix()).not.toBe(first);
  });
});

describe('the detached worker process', () => {
  it('listens for SIGTERM as a stop request and removes its listener when the run ends', () => {
    const before = process.listenerCount('SIGTERM');
    let stops = 0;

    const unsubscribe = stopOnSigterm(() => { stops += 1; });
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    process.emit('SIGTERM');
    unsubscribe();

    expect(stops).toBe(1);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('resolves with no output and no listener left when the checkout is not named, and never throws', async () => {
    const before = process.listenerCount('SIGTERM');
    const saved = process.env[NAMES.claudeProjectDirEnv];
    delete process.env[NAMES.claudeProjectDirEnv];
    const written: unknown[] = [];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { written.push(chunk); return true; });
    const errOut = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { written.push(chunk); return true; });
    try {
      await expect(runWorkerProcess()).resolves.toBeUndefined();
    } finally {
      out.mockRestore();
      errOut.mockRestore();
      if (saved !== undefined) process.env[NAMES.claudeProjectDirEnv] = saved;
    }

    expect(written).toEqual([]);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });
});

describe('the start of a run', () => {
  it('sets the private umask for the run, restores the old one and cancels the 300-second watchdog', async () => {
    const rig = createRig();
    rig.seed(2, 3);

    await rig.go();

    expect(rig.umasks).toEqual([0o077, 0o022]);
    expect(rig.timers.delays).toEqual([WATCHDOG_MS, PURGE_POLL_MS]);
    expect(rig.timers.pending()).toBe(0);
  });

  it('turns devflow curation off for the checkout of CLAUDE_PROJECT_DIR', async () => {
    const rig = createRig();
    const config = seedDevflow(rig.project.root, '{\n  "reviewPublication": "auto"\n}\n');

    const outcome = await rig.go();

    expect(outcome.status).toBe('idle');
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ reviewPublication: 'auto', features: { curation: false } });
  });

  it('goes on after a refused switch and logs a code only', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const config = seedDevflow(rig.project.root, '{ not json');

    const outcome = await rig.go();

    expect(outcome.status).toBe('committed');
    expect(rig.requests).toHaveLength(1);
    expect(readFileSync(config, 'utf8')).toBe('{ not json');
    expect(rig.errorCodes()).toContain('UNTRUSTED_FILE');
    expect(rig.errorText()).not.toContain('not json');
  });
});

describe('TP-60 the batch holds only the eligible main-agent kinds', () => {
  it('leaves out tool, system and subagent text', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), [
      'First rule from the user zz-user-1.', 'Second rule from the user zz-user-2.', 'Third rule from the user zz-user-3.',
      { text: 'Assistant reply zz-assistant.', kind: 'assistant' },
      { text: 'Tool call zz-tool-use.', kind: 'tool_use', tool: 'Bash' },
      { text: 'Tool output zz-tool-result.', kind: 'tool_result' },
      { text: 'System note zz-system.', kind: 'system' },
      { text: 'Summary of the work zz-summary.', kind: 'summary' },
      { text: 'Prompt of a subagent zz-sub-user.', kind: 'user', agent: SUBAGENT },
      { text: 'Reply of a subagent zz-sub-assistant.', kind: 'assistant', agent: SUBAGENT },
    ]);
    rig.writer.capture(sessionId(2), ['Fourth rule from the user zz-user-4.', 'Fifth rule from the user zz-user-5.']);

    await rig.go();

    const [request] = rig.requests;
    const first = `${sessionId(1)}#`;
    const kept = [...(request?.batch.batch.keys() ?? [])].filter(key => key.startsWith(first)).map(key => Number(key.slice(first.length)));
    expect(kept).toEqual([1, 2, 3, 4, 8]);
    for (const left of ['zz-tool-use', 'zz-tool-result', 'zz-system', 'zz-sub-user', 'zz-sub-assistant']) {
      expect(request?.batch.stdin).not.toContain(left);
    }
    for (const kept of ['zz-user-1', 'zz-assistant', 'zz-summary', 'zz-user-5']) expect(request?.batch.stdin).toContain(kept);
  });

  it('does not count the user events of a subagent towards the five', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), [
      'First rule from the user.', 'Second rule from the user.', 'Third rule from the user.', 'Fourth rule from the user.',
      { text: 'Prompt one of a subagent.', kind: 'user', agent: SUBAGENT },
      { text: 'Prompt two of a subagent.', kind: 'user', agent: SUBAGENT },
    ]);

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'idle', reason: 'few-events' });
    expect(rig.requests).toHaveLength(0);
  });
});

describe('TP-69 the bootstrap takes the ten newest live sessions and freezes the upper cursor', () => {
  it('delivers only the newest ten of a large archive and keeps the upper cursor on later runs', async () => {
    const rig = createRig();
    const ids = rig.seed(25, 1);
    rig.script(answer(() => []), answer(() => []));

    await rig.go();

    expect(new Set(sentSessions(rig.requests[0]!))).toEqual(new Set(ids.slice(15)));
    expect(rig.tap.reads.filter(read => ids.slice(0, 15).includes(read.sessionId as SessionId))).toEqual([]);
    expect(rig.tap.calls.listRecentSessions).toBe(1);
    expect(rig.snapshot().header).toEqual({ position: 25, upper: 25 });
    expect(deliveryCursor(rig)).toBe(25);

    rig.advance(STAMP_WINDOW);
    for (const index of [26, 27, 28]) rig.writer.capture(sessionId(index), ['A new rule from the user.', 'Another new rule.']);
    await rig.go();

    expect(new Set(sentSessions(rig.requests[1]!))).toEqual(new Set([sessionId(26), sessionId(27), sessionId(28)]));
    expect(rig.tap.calls.listRecentSessions).toBe(1);
    expect(rig.snapshot().header).toEqual({ position: 28, upper: 25 });
    expect(deliveryCursor(rig)).toBe(28);
  });
});

describe('the first run while two sessions of the archive share a number', () => {
  it('ends as busy, stores no position and sets no back-off, and the next run bootstraps', async () => {
    let shared = true;
    const rig = createRig({ archive: {
      listRecentSessions: (p, options) => {
        const recent = archive.listRecentSessions(p, options);
        return recent.ok && shared ? ok({ ...recent.value, sharedNumber: true as const }) : recent;
      },
    } });
    const ids = rig.seed(12, 1);
    rig.script(answer(() => []));

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'failed', reason: 'LOCK_BUSY', parked: false });
    expect(rig.requests).toHaveLength(0);
    expect(rig.snapshot(ids).header).toEqual({ position: 0, upper: null });
    expect(rows(rig, 'SELECT * FROM cursors')).toEqual([]);
    expect(rows(rig, 'SELECT * FROM session_scan')).toEqual([]);
    expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });

    shared = false;
    rig.advance(STAMP_WINDOW);
    await rig.go();

    expect(new Set(sentSessions(rig.requests[0]!))).toEqual(new Set(ids.slice(2)));
    expect(rig.snapshot().header).toEqual({ position: 12, upper: 12 });
  });
});

describe('TP-72 a stale claim is taken over after 900 seconds and a zero-delta reply commits valid positions', () => {
  it('leaves a live claim alone and takes the claim over when its heartbeat is 900 seconds old', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    holdClaim(rig, rig.time.now);

    rig.advance(100_000);
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'claim-held' });
    expect(rig.requests).toHaveLength(0);

    rig.advance(800_000);
    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'committed', deltas: 0 });
    expect(rig.requests).toHaveLength(1);
    expect(countOf(rig, 'claims')).toBe(0);
    expect(positions(rig, ids)).toEqual([[3, 3, 0], [3, 3, 0]]);
    expect(deliveryCursor(rig)).toBe(2);
  });
});

const readsOf = (rig: Rig): number => rig.tap.calls.readEvents;
const headerCallsOf = (rig: Rig): number => rig.tap.calls.listRecentSessions + rig.tap.calls.listSessions;
const longText = (index: number): string => `${'r'.repeat(3_000)} ${index}`;
const assistantOnly = (rig: Rig, from: number, to: number): void => {
  for (let index = from; index <= to; index += 1) {
    rig.writer.capture(sessionId(index), [{ text: `A note of the assistant, number ${index}.`, kind: 'assistant' }]);
  }
};

describe('TP-78 fewer than five eligible user events make no model call but keep safe scan progress', () => {
  it('counts the events, keeps the scan position and frees the slot, then resumes after the fifth event', async () => {
    const rig = createRig();
    const [id] = rig.seed(1, 4);

    const first = await rig.go();

    expect(first).toMatchObject({ status: 'idle', reason: 'few-events' });
    expect(rig.requests).toHaveLength(0);
    expect(positions(rig, [id!])).toEqual([[4, 0, 4]]);
    expect(rows(rig, 'SELECT state FROM slots')).toEqual([{ state: 'freed' }]);
    expect(countOf(rig, 'claims')).toBe(0);

    rig.writer.capture(id!, ['The fifth rule from the user.']);
    rig.advance(STAMP_WINDOW);
    const scansBefore = rig.tap.reads.length;
    const second = await rig.go();

    expect(second.status).toBe('committed');
    expect(rig.requests).toHaveLength(1);
    const scans = rig.tap.reads.slice(scansBefore).filter(read => read.kinds.length === 1);
    expect(scans.map(read => read.afterSeq)).toEqual([4]);
    expect([...rig.requests[0]!.batch.batch.keys()]).toHaveLength(5);
  });
});

describe('TP-63 a scan that is cut off by the read limit resumes without skipping delivery', () => {
  it('stops after ten scan reads, keeps the positions and delivers every event on the next run', async () => {
    const rig = createRig();
    rig.seed(1, 5);
    await rig.go();
    assistantOnly(rig, 2, 15);
    rig.writer.capture(sessionId(16), ['Rule one.', 'Rule two.', 'Rule three.', 'Rule four.', 'Rule five.']);

    rig.advance(STAMP_WINDOW);
    const before = readsOf(rig);
    const cut = await rig.go();

    expect(cut).toMatchObject({ status: 'idle', reason: 'few-events' });
    expect(readsOf(rig) - before).toBe(10);
    const scanned = Array.from({ length: 10 }, (_, index) => sessionId(index + 2));
    expect(positions(rig, scanned)).toEqual(scanned.map(() => [1, 1, 0]));
    expect(rig.snapshot().header.position).toBe(11);

    rig.advance(STAMP_WINDOW);
    const resumedAt = rig.tap.reads.length;
    const before2 = readsOf(rig);
    const resumed = await rig.go();

    expect(resumed.status).toBe('committed');
    expect(readsOf(rig) - before2).toBeLessThanOrEqual(20);
    const again = rig.tap.reads.slice(resumedAt).filter(read => read.kinds.length === 1 && scanned.includes(read.sessionId as SessionId));
    expect(again).toEqual([]);
    const sent = [...rig.requests[1]!.batch.batch.keys()];
    for (let seq = 1; seq <= 5; seq += 1) expect(sent).toContain(`${sessionId(16)}#${seq}`);
    expect(deliveryCursor(rig)).toBe(16);
  });
});

describe('TP-64 the header cursor advances across runs on pages that hold no user event', () => {
  it('moves over at most eight sessions in a run and finishes in the next run', async () => {
    const rig = createRig({ limits: { headerPage: 2 } });
    rig.seed(1, 5);
    await rig.go();
    assistantOnly(rig, 2, 15);
    const marks: number[] = [];

    for (const _run of [1, 2]) {
      rig.advance(STAMP_WINDOW);
      const calls = headerCallsOf(rig);
      expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'few-events' });
      expect(headerCallsOf(rig) - calls).toBeLessThanOrEqual(5);
      marks.push(rig.snapshot().header.position);
    }

    expect(marks).toEqual([9, 15]);
    expect(rig.requests).toHaveLength(1);
  });
});

describe('extract text and scan totals', () => {
  it('keeps the age and measured size when 30 open sessions exhaust the reads', () => {
    const rig = createRig();
    const ids = Array.from({ length: 30 }, (_, n) => sessionId(n + 1));
    for (const id of ids) rig.writer.capture(id, [{ kind: 'user', text: 'Keep the example short.', at: new Date(T0).toISOString() }]);
    const initial = { nowMs: T0, header: { position: 0, upper: 0 }, delivery: 0, positionsOf: () => ok(new Map()) };
    const first = good(scanArchive(rig.project.project, rig.tap.archive, DEFAULT_SCAN_LIMITS, initial));
    expect(first.tracked).toHaveLength(30);
    expect(first.tracked.find(row => row.sessionId === ids[29])?.position.oldestMs).toBe(T0);

    const stored = new Map(first.tracked.map(row => [row.sessionId, row.position]));
    const second = good(scanArchive(rig.project.project, rig.tap.archive, DEFAULT_SCAN_LIMITS, {
      ...initial, nowMs: T0 + MINUTE, header: first.header, positionsOf: () => ok(stored),
    }));
    expect(second.tracked.find(row => row.sessionId === ids[0])?.position).toMatchObject({ chars: 23, oldestMs: T0 });
    expect(second.tracked.find(row => row.sessionId === ids[29])?.position.oldestMs).toBe(T0);
  });

  it('keeps the age but not the sent size after a partial delivery', () => {
    const rig = createRig();
    const id = sessionId(1);
    rig.writer.capture(id, ['One.', 'Two.']);
    const stored = { scanSeq: 2, deliverSeq: 0, userEvents: 2, chars: 8, oldestMs: T0 - HOUR };
    const scanned = good(scanArchive(rig.project.project, rig.tap.archive, DEFAULT_SCAN_LIMITS, {
      nowMs: T0, header: { position: 1, upper: 1 }, delivery: 0, positionsOf: () => ok(new Map([[id, stored]])),
    }));
    const delivery = good(deliverArchive(rig.project.project, rig.tap.archive, { ...DEFAULT_SCAN_LIMITS, eventPage: 1 }, {
      nowMs: T0, mode: 'extract', items: [], tracked: scanned.tracked.map(({ text: _text, ...row }) => ({ ...row, position: stored })),
      trust: 1, use: { headerPages: 1, scanReads: 10, deliveryReads: 9 }, delivery: 0,
    }));
    expect(delivery.moves).toMatchObject([{ sessionId: id, deliverSeq: 1, chars: 0, oldestMs: stored.oldestMs }]);
  });

  it('selects the last answer across scan and delivery pages, and keeps the summary', async () => {
    const rig = createRig({ limits: { eventPage: 3 } });
    const id = sessionId(1);
    rig.writer.capture(id, ['First.', { kind: 'assistant', text: 'Draft.' }, { kind: 'summary', text: 'Summary.' },
      { kind: 'assistant', text: 'Answer.' }, 'Next.', 'Third.', 'Fourth.', 'Fifth.']);

    await rig.go();

    expect(citesOf(rig, 0)).toEqual([1, 3, 4, 5, 6, 7, 8].map(seq => `${id}#${seq}`));
    expect(positions(rig, [id])).toEqual([[8, 8, 0]]);
  });

  it('passes a tail of 200 assistant events without another call', async () => {
    const rig = createRig();
    const [id] = rig.seed(1, 5);
    await rig.go();
    rig.writer.capture(id!, Array.from({ length: 200 }, () => ({ kind: 'assistant', text: 'A reply.' })));
    rig.writer.endSession(id!);

    await runLater(rig);

    expect(rig.requests).toHaveLength(1);
    expect(rig.snapshot([id!]).sessions).toMatchObject([{ deliverSeq: 205, chars: 0, oldestMs: null }]);
  });

  it('stores the selected and cut text of a session of each class without a call', async () => {
    const rig = createRig();
    const [mine, other] = [sessionId(1), agentId(1)];
    const at = '2026-12-14T01:00:00Z';
    rig.writer.capture(mine, [{ kind: 'user', text: 'u'.repeat(4_100), at }, { kind: 'assistant', text: 'Draft.' },
      { kind: 'assistant', text: 'a'.repeat(1_600) }, { kind: 'summary', text: 'Summary.' }]);
    rig.writer.capture(other, [{ kind: 'system', text: 'Joined ', at }, { kind: 'system', text: 'prompt.' },
      { kind: 'assistant', text: 'Old.' }, { kind: 'assistant', text: 'Last.' }]);
    rig.writer.side(other, { prompts: [[1, 2, 'later']], estimated: [[1, 1]] });

    await rig.go();

    expect(rig.requests).toHaveLength(0);
    expect(rig.snapshot([mine, other]).sessions).toMatchObject([
      { sessionId: mine, chars: 5_508, oldestMs: Date.parse(at) },
      { sessionId: other, chars: 19, oldestMs: rig.time.now },
    ]);
  });

  it('does not deliver text that a purge removes between scan and pack', async () => {
    const id = sessionId(1);
    const rig = createRig({ archive: { readEvents: (p, session, opts) => {
      if (session === id && rig.snapshot([id]).sessions.some(row => row.scanSeq > 0)) rig.writer.remove(id, 'forget');
      return archive.readEvents(p, session, opts);
    } } });
    rig.seed(1, 5);

    await rig.go();

    expect(rig.requests).toHaveLength(0);
    expect(rig.snapshot([id]).sessions[0]?.deliverSeq).toBe(0);
  });
});

describe('TP-65 a partial pack eventually advances without skipping an eligible event', () => {
  it('sends every event once over two runs and moves the project cursor past complete headers only', async () => {
    const rig = createRig();
    for (const index of [1, 2]) {
      rig.writer.capture(sessionId(index), Array.from({ length: 10 }, (_, seq) => longText(seq + 1)));
    }

    await rig.go();
    const first = [...rig.requests[0]!.batch.batch.keys()];

    expect(first.length).toBeGreaterThan(10);
    expect(first.length).toBeLessThan(20);
    const [one, two] = positions(rig, [sessionId(1), sessionId(2)]);
    expect(one).toEqual([10, 10, 0]);
    expect(two?.[1]).toBe(first.length - 10);
    const rest = Array.from({ length: 20 - first.length }, (_, at) => longText(first.length - 9 + at));
    expect(rig.snapshot([sessionId(1), sessionId(2)]).sessions).toMatchObject([
      { chars: 0, oldestMs: null },
      { chars: rest.reduce((sum, text) => sum + text.length, 0), oldestMs: Date.parse('2026-12-14T00:00:00Z') },
    ]);
    expect(deliveryCursor(rig)).toBe(1);

    rig.advance(STAMP_WINDOW);
    rig.script(answer(() => []));
    await rig.go();
    const second = [...rig.requests[1]!.batch.batch.keys()];

    expect([...first, ...second].toSorted()).toEqual(
      [1, 2].flatMap(index => Array.from({ length: 10 }, (_, seq) => `${sessionId(index)}#${seq + 1}`)).toSorted(),
    );
    expect(new Set([...first, ...second]).size).toBe(20);
    expect(deliveryCursor(rig)).toBe(2);
  });
});

describe('TP-66 a resumed session keeps its positions and the project cursor passes complete headers only', () => {
  it('reads a session that came back after the stored positions and passes both headers in capture order', async () => {
    const rig = createRig();
    for (const index of [1, 2]) {
      rig.writer.capture(sessionId(index), Array.from({ length: 10 }, (_, seq) => longText(seq + 1)));
    }
    await rig.go();
    expect(deliveryCursor(rig)).toBe(1);
    rig.writer.capture(sessionId(1), ['A rule from the resumed session.', 'Another rule from it.', 'A third rule.']);

    rig.advance(STAMP_WINDOW);
    const mark = rig.tap.reads.length;
    await rig.go();

    const resumed = rig.tap.reads.slice(mark).filter(read => read.sessionId === sessionId(1));
    expect(resumed.length).toBeGreaterThan(0);
    expect(resumed.every(read => read.afterSeq >= 10)).toBe(true);
    expect(positions(rig, [sessionId(1), sessionId(2)])).toEqual([[13, 13, 0], [10, 10, 0]]);
    expect(deliveryCursor(rig)).toBe(3);
  });
});

describe('TP-67 each run respects the header page and event read limits and keeps unfinished positions', () => {
  it('reads at most 20 event pages and five header pages, then resumes from the stored positions', async () => {
    const rig = createRig({ limits: { eventPage: 2 } });
    const ids = rig.seed(3, 12);

    await rig.go();

    expect(readsOf(rig)).toBeLessThanOrEqual(20);
    expect(headerCallsOf(rig)).toBeLessThanOrEqual(5);
    const stored = positions(rig, ids);
    expect(stored[0]).toEqual([12, 12, 0]);
    expect(stored[1]?.[0]).toBeLessThan(12);

    rig.advance(STAMP_WINDOW);
    const mark = rig.tap.reads.length;
    const before = readsOf(rig);
    await rig.go();

    expect(readsOf(rig) - before).toBeLessThanOrEqual(20);
    const second = rig.tap.reads.slice(mark).find(read => read.sessionId === ids[1]);
    expect(second?.afterSeq).toBe(stored[1]?.[0]);
    expect(rig.tap.reads.slice(mark).filter(read => read.sessionId === ids[0])).toEqual([]);
  });
});

const pendingPurge = (rig: Rig, session: SessionId): void => {
  rig.raw(db => db.prepare('INSERT INTO pending_purges (token, session_id, created_ms, confirmed) VALUES (?, ?, ?, 0)')
    .run('pendingtoken'.padEnd(24, 'x'), session, rig.time.now));
};

const failureOf = (rig: Rig): { readonly count: number; readonly key: string | null; readonly backoffUntilMs: number } => {
  const { failureCount, failureKey, backoffUntilMs } = rig.snapshot().budgets;
  return { count: failureCount, key: failureKey, backoffUntilMs };
};

describe('daily curator allowance', () => {
  const midnight = Math.ceil(T0 / DAY) * DAY;
  function atEndOfDay(): Rig {
    const rig = createRig();
    rig.time.now = midnight - HOUR;
    rig.seed(2, 3);
    return rig;
  }
  function priorCall(rig: Rig, offset: number, inputTokens: number | null, outputTokens: number | null = 0): void {
    good(logCuratorCall(rig.project.project, {
      at: new Date(rig.time.now + offset).toISOString(), code: 'ok', inputTokens, outputTokens,
    }, archive));
  }
  it('waits when the next pack exceeds the allowance and sends the same events next UTC day', async () => {
    const rig = atEndOfDay();
    priorCall(rig, -HOUR, 131_000, 9_000);
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'daily-limit' });
    expect(rig.requests).toHaveLength(0);
    expect(failureOf(rig).count).toBe(0);
    expect(countOf(rig, 'parked_batches')).toBe(0);
    expect(rows(rig, 'SELECT state FROM slots')).toEqual([{ state: 'freed' }]);
    rig.advance(HOUR);
    expect(await rig.go()).toMatchObject({ status: 'committed' });
    expect(sentSessions(rig.requests[0]!)).toEqual([sessionId(1), sessionId(2)]);
  });
  it('keeps charges after a clock rollback across midnight but ignores a date far ahead', async () => {
    const rig = atEndOfDay();
    priorCall(rig, 2 * HOUR, 140_000);
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'daily-limit' });
    rig.advance(-2 * DAY);
    expect(await rig.go()).toMatchObject({ status: 'committed' });
  });
  it('keeps a missing charge if the clock jumps far ahead and back', async () => {
    const rig = createRig();
    rig.time.now = midnight - HOUR;
    priorCall(rig, -3 * HOUR, 95_000);
    rig.raw(db => db.prepare(`INSERT INTO slots (reserved_ms, token, state) VALUES (?, ?, 'used')`)
      .run(rig.time.now - HOUR, 'usedslot'.padEnd(24, 'x')));
    rig.advance(2 * DAY);
    expect(await rig.go()).toMatchObject({ reason: 'few-events' });
    rig.advance(-2 * DAY);
    rig.seed(2, 3);
    expect(await rig.go()).toMatchObject({ reason: 'daily-limit' });
  });
  it.each(['unknown usage', 'missing log line'])('charges a full pack for %s', async kind => {
    const rig = atEndOfDay();
    priorCall(rig, -3 * HOUR, 95_000);
    if (kind === 'unknown usage') priorCall(rig, -HOUR, null, null);
    rig.raw(db => db.prepare(`INSERT INTO slots (reserved_ms, token, state) VALUES (?, ?, 'used')`)
      .run(rig.time.now - HOUR, 'usedslot'.padEnd(24, 'x')));
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'daily-limit' });
    expect(rig.requests).toHaveLength(0);
  });
  it('holds the dispatch charge if a competing worker runs after a crash', async () => {
    const rig = atEndOfDay();
    priorCall(rig, -HOUR, 118_000);
    const model = hang();
    rig.script(model.behaviour);
    const stop = stopper();
    const first = rig.go({ onStop: stop.onStop });
    expect(await rig.go()).toMatchObject({ reason: 'claim-held' });
    stop.trigger();
    await first;
    rig.advance(31 * MINUTE);
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'daily-limit' });
    expect(rig.requests).toHaveLength(1);
  });
  it('does not clear a due review when its pack exceeds the remaining allowance', async () => {
    const rig = atEndOfDay();
    priorCall(rig, -HOUR, 140_000);
    storeWrites(rig, { items: [put('review', 'lesson', 'Review this note.')], budget: { reviewDue: true } });
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'daily-limit' });
    expect(rig.snapshot().budgets.reviewDue).toBe(true);
  });
  it('prints today’s counts, limits, and wait in status and doctor', async () => {
    const rig = atEndOfDay();
    priorCall(rig, -HOUR, 135_000, 5_000);
    await rig.go();
    const status = await runCommand(['status'], { cwd: rig.project.root }, { command: { now: () => rig.time.now } });
    expect(status.stdout.join('\n')).toContain('UTC today: 1/10 calls, 140000/150000 tokens');
    expect(status.stdout.join('\n')).toContain('The daily limit is reached. The curator goes on tomorrow (UTC).');
    const report = doctor(rig.project.project, {
      archive, stages: noStages, git, now: () => rig.time.now, busyMs: 500, env: () => ({}), version: () => ok('2.1.358'),
    });
    expect(report).toMatchObject({ ok: true, value: { dailyUsage: { calls: 1, tokens: 140_000, waiting: true } } });
  });

  const logPath = (rig: Rig, suffix = ''): string => join(rig.project.curationDir, `${NAMES.curatorCallLog}${suffix}`);
  /** Set the time of the last change of a log on the clock of the rig. */
  const changedAt = (rig: Rig, atMs: number, suffix = ''): void => utimesSync(logPath(rig, suffix), atMs / 1_000, atMs / 1_000);
  function writeLog(rig: Rig, content: string, changedMs = rig.time.now, suffix = ''): void {
    writeFileSync(logPath(rig, suffix), content, { mode: 0o600 });
    changedAt(rig, changedMs, suffix);
  }
  const logLine = (atMs: number, extra: Record<string, unknown> = {}): string =>
    `${JSON.stringify({ at: new Date(atMs).toISOString(), code: 'ok', inputTokens: 100, outputTokens: 0, ...extra })}\n`;
  const doctorOf = (rig: Rig) => doctor(rig.project.project, {
    archive, stages: noStages, git, now: () => rig.time.now, busyMs: 500, env: () => ({}), version: () => ok('2.1.358'),
  });
  const statusOf = async (rig: Rig): Promise<string> =>
    (await runCommand(['status'], { cwd: rig.project.root }, { command: { now: () => rig.time.now } })).stdout.join('\n');
  const usedSlot = (rig: Rig, atMs: number, name: string): void => {
    rig.raw(db => db.prepare(`INSERT INTO slots (reserved_ms, token, state) VALUES (?, ?, 'used')`).run(atMs, name.padEnd(24, 'x')));
  };
  async function runsNextDay(rig: Rig): Promise<void> {
    rig.advance(DAY);
    rig.seed(2, 3, 'A later rule');
    expect(await rig.go()).toMatchObject({ status: 'committed' });
  }

  it.each<[string, (rig: Rig) => void, { calls: number; tokens: number }]>([
    ['a cut last line of an old day', rig => {
      const old = rig.time.now - DAY;
      writeLog(rig, logLine(old - HOUR) + logLine(old).slice(0, -20), old);
    }, { calls: 0, tokens: 0 }],
    ['a bad line of today', rig => writeLog(rig, '{broken\n'), { calls: 1, tokens: FULL }],
    ['a bad line in the rotated file', rig => {
      writeLog(rig, '{broken\n', rig.time.now, '.1');
      writeLog(rig, logLine(rig.time.now - HOUR));
    }, { calls: 2, tokens: FULL + 100 }],
    ['a line with an unknown key', rig => writeLog(rig, logLine(rig.time.now - HOUR, { turns: 2 })), { calls: 1, tokens: FULL }],
  ])('goes on after %s, today and the next day', async (_, damage, today) => {
    const rig = atEndOfDay();
    damage(rig);
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: today, damagedLogLines: 1, dailyUsageFault: null } });
    expect(await rig.go()).toMatchObject({ status: 'committed' });
    changedAt(rig, rig.time.now);
    await runsNextDay(rig);
  });

  it('waits one day when the damaged lines of today can fill the allowance', async () => {
    const rig = atEndOfDay();
    writeLog(rig, '{one\n{two\n{three\n');
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'daily-limit' });
    await runsNextDay(rig);
  });

  it.each<[string, (rig: Rig) => void]>([
    ['a later line of an earlier day in the same file', rig => writeLog(rig, `{broken\n${logLine(rig.time.now - DAY)}`)],
    ['a line of an earlier day in the newer file', rig => {
      writeLog(rig, '{broken\n', rig.time.now, '.1');
      writeLog(rig, logLine(rig.time.now - DAY));
    }],
    ['a file that was last changed yesterday', rig => writeLog(rig, '{broken\n', rig.time.now - DAY)],
    ['a file with a time of change far ahead', rig => writeLog(rig, '{broken\n', rig.time.now + 30 * DAY)],
  ])('does not count a damaged line for today with %s', (_, damage) => {
    const rig = atEndOfDay();
    damage(rig);
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: { calls: 0, tokens: 0 }, damagedLogLines: 1 } });
  });

  it('counts a damaged line and a used slot with no line as one lost call', () => {
    const rig = atEndOfDay();
    writeLog(rig, '{broken\n');
    usedSlot(rig, rig.time.now - HOUR, 'first');
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: { calls: 1, tokens: FULL } } });
    usedSlot(rig, rig.time.now - 2 * HOUR, 'second');
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: { calls: 2, tokens: 2 * FULL } } });
  });

  it.each(['', '.1'])('names the call log that it cannot trust (suffix "%s") and goes on without it', async suffix => {
    const rig = atEndOfDay();
    writeLog(rig, logLine(rig.time.now - HOUR), rig.time.now, suffix);
    chmodSync(logPath(rig, suffix), 0o644);
    const fault = `The curator makes no call, because it cannot read curation/calls.log${suffix} in the archive store. ` +
      'Delete that file. The curator then starts a new one.';
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'daily-usage-unavailable' });
    expect(rig.requests).toHaveLength(0);
    expect(failureOf(rig).count).toBe(0);
    expect(await statusOf(rig)).toContain(fault);
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: {
      callLogCheck: 'UNTRUSTED_FILE', dailyUsage: null, dailyUsageFault: fault,
    } });
    rmSync(logPath(rig, suffix));
    rig.advance(31 * MINUTE);
    expect(await rig.go()).toMatchObject({ status: 'committed' });
  });

  it('goes on after a damaged wait value, because the value is only a notice', async () => {
    const rig = atEndOfDay();
    rig.raw(db => db.exec(`INSERT INTO config (key, value) VALUES ('curator_daily_wait_ms', 'x')`));
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: { waiting: false }, dailyUsageFault: null } });
    expect(await rig.go()).toMatchObject({ status: 'committed' });
  });

  it('shows the fault of the database in doctor when the log is not the cause', async () => {
    const rig = atEndOfDay();
    // More used slots than a reader accepts.
    rig.raw(db => db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
      INSERT INTO slots (reserved_ms, token, state) SELECT ?, printf('many-used-slots-%04d', i), 'used' FROM n`).run(rig.time.now - HOUR));
    const fault = 'The curator makes no call, because it cannot read today’s usage from curation/curation.db ' +
      'in the archive store. Try again later. If this text stays, report it as a fault of the archive.';
    expect(await statusOf(rig)).toContain(fault);
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: null, dailyUsageFault: fault } });
  });

  it.each(['the wait', 'an unreadable count'])('keeps the weekly review due after %s', async kind => {
    const rig = atEndOfDay();
    storeWrites(rig, { items: [put('review', 'lesson', 'Review this note.')] });
    expect(rig.snapshot().budgets).toMatchObject({ reviewDue: false, maintenanceMs: null });
    if (kind === 'the wait') priorCall(rig, -HOUR, 140_000);
    else {
      writeLog(rig, logLine(rig.time.now - HOUR));
      chmodSync(logPath(rig), 0o644);
    }
    expect(await rig.go()).toMatchObject({ status: 'idle' });
    expect(rig.requests).toHaveLength(0);
    expect(rig.snapshot().budgets.reviewDue).toBe(true);
    if (kind !== 'the wait') rmSync(logPath(rig));
    rig.advance(DAY);
    expect(await rig.go()).toMatchObject({ status: 'committed' });
    expect(rig.requests.map(request => request.batch.mode)).toEqual(['review']);
    expect(rig.snapshot().budgets.reviewDue).toBe(false);
  });

  it('says that the 10 calls of the last 24 hours block, when the day itself has room', async () => {
    const rig = createRig();
    rig.time.now = midnight + HOUR;
    for (let n = 0; n < 10; n += 1) usedSlot(rig, rig.time.now - 2 * HOUR - n * MINUTE, `slot${n}`);
    const notice = 'The curator made 10 calls in the last 24 hours. It waits until the oldest of these calls is 24 hours old.';
    expect(await statusOf(rig)).toContain(notice);
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: { calls: 0, waiting: true, notice } } });
    rig.advance(22 * HOUR);
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: { waiting: false, notice: null } } });
  });

  it('names the 24 hours, not the next day, when 10 calls of today block longer', async () => {
    const rig = atEndOfDay();
    for (let n = 0; n < 10; n += 1) {
      usedSlot(rig, rig.time.now - HOUR - n * MINUTE, `today${n}`);
      priorCall(rig, -HOUR - n * MINUTE, 100);
    }
    expect(await rig.go()).toMatchObject({ status: 'idle' });
    const status = await statusOf(rig);
    expect(status).toContain('It waits until the oldest of these calls is 24 hours old.');
    expect(status).not.toContain('tomorrow');
  });

  it('makes no 11th call of the day when the log holds 10', async () => {
    const rig = atEndOfDay();
    for (let n = 0; n < 10; n += 1) priorCall(rig, -HOUR - n * MINUTE, 100);
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'daily-limit' });
    expect(rig.requests).toHaveLength(0);
  });

  it('checks the 10 calls of 24 hours again at dispatch', async () => {
    let armed = true;
    const holder: { rig?: Rig } = {};
    const rig = createRig({ archive: { readEvents: (p, id, options) => {
      if (armed) {
        armed = false;
        // Ten calls of the day before arrive after the claim. Only the check of 24 hours can see them.
        for (let n = 0; n < 10; n += 1) usedSlot(holder.rig!, holder.rig!.time.now - 2 * HOUR - n * MINUTE, `late${n}`);
      }
      return archive.readEvents(p, id, options);
    } } });
    holder.rig = rig;
    rig.time.now = midnight + HOUR;
    rig.seed(2, 3);
    expect(await rig.go()).toMatchObject({ reason: 'CURATION_SLOT_LIMIT' });
    expect(rig.requests).toHaveLength(0);
  });

  it.each([[3, 1], [6, 2]])('matches a line %s minutes after its slot as %s call(s)', (minutes, calls) => {
    const rig = atEndOfDay();
    usedSlot(rig, rig.time.now - HOUR, 'oldform');
    priorCall(rig, -HOUR + minutes * MINUTE, 100);
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: { calls } } });
  });

  it('clears the wait when a later pack of the same day is sent', async () => {
    const rig = atEndOfDay();
    rig.time.now = midnight - 3 * HOUR;
    priorCall(rig, -HOUR, 140_000);
    expect(await rig.go()).toMatchObject({ reason: 'daily-limit' });
    rmSync(logPath(rig));
    rig.advance(31 * MINUTE);
    expect(await rig.go()).toMatchObject({ status: 'committed' });
    expect(doctorOf(rig)).toMatchObject({ ok: true, value: { dailyUsage: { waiting: false, notice: null } } });
  });
});

describe('TP-76 the claim rechecks the slot limits and unused slots are released', () => {
  it('refuses at the slot limit with no model call, no new slot and no claim left', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    rig.raw(db => db.prepare(`INSERT INTO slots (reserved_ms, token, state) VALUES (?, ?, 'used')`)
      .run(T0 - 10 * MINUTE, 'oldtoken'.padEnd(24, 'x')));

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'idle', reason: 'slot-limit' });
    expect(rig.requests).toHaveLength(0);
    expect(countOf(rig, 'slots')).toBe(1);
    expect(countOf(rig, 'claims')).toBe(0);
  });

  it('lets one of two workers that start together call the model and holds one slot for it', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const model = hang();
    rig.script(model.behaviour);
    const stop = stopper();

    const first = rig.go({ onStop: stop.onStop });
    expect(model.started()).toBe(true);
    const second = await rig.go();

    expect(second).toMatchObject({ status: 'idle', reason: 'claim-held' });
    expect(rig.requests).toHaveLength(1);
    expect(rows(rig, 'SELECT state FROM slots')).toEqual([{ state: 'used' }]);
    stop.trigger();
    expect(await first).toMatchObject({ status: 'stale' });
  });

  it('reserves no slot for a run that the spawn window refuses', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    await rig.go();
    rig.advance(10 * MINUTE);

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'idle', reason: 'window' });
    expect(rows(rig, 'SELECT state FROM slots')).toEqual([{ state: 'used' }]);
    expect(rig.requests).toHaveLength(1);
  });
});

describe('TP-77 the deletion drain bypasses the spawn window and runs before the budget and event checks', () => {
  it('purges a forgotten session while the window is closed, a back-off holds and no new event came', async () => {
    const rig = createRig();
    const { ids, itemId } = await withLesson(rig);
    expect(rig.snapshot().items.map(item => item.id)).toEqual([itemId]);
    rig.writer.remove(ids[0]!, 'forget');
    rig.raw(db => db.prepare('UPDATE budgets SET backoff_until_ms = ? WHERE id = 1').run(T0 + 10 * HOUR));
    rig.advance(5 * MINUTE);
    const listed = rig.tap.calls.listDeletions;

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'idle', reason: 'backoff' });
    expect(rig.tap.calls.listDeletions).toBeGreaterThan(listed);
    expect(rig.requests).toHaveLength(1);
    expect(rig.snapshot().items).toEqual([]);
  });
});

describe('TP-83 the 300-second watchdog exits safely and a later worker takes over the stale claim', () => {
  it('stops the child, keeps the claim and leaves the takeover to the next worker', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const model = hang();
    rig.script(model.behaviour);

    const running = rig.go();
    expect(rig.timers.delays).toEqual([WATCHDOG_MS, PURGE_POLL_MS]);
    rig.timers.fire(WATCHDOG_MS);
    const outcome = await running;

    expect(outcome).toMatchObject({ status: 'watchdog' });
    expect(model.stops()).toBeGreaterThanOrEqual(1);
    expect(countOf(rig, 'claims')).toBe(1);
    expect(failureOf(rig).count).toBe(0);
    expect(rig.snapshot().items).toHaveLength(0);

    rig.advance(100_000);
    expect(await rig.go()).toMatchObject({ status: 'idle' });
    expect(rig.requests).toHaveLength(1);

    rig.advance(STAMP_WINDOW);
    expect(await rig.go()).toMatchObject({ status: 'committed' });
    expect(rig.requests).toHaveLength(2);
    expect(countOf(rig, 'claims')).toBe(0);
  });
});

describe('TP-95 a pending purge blocks the dispatch', () => {
  it('makes no model call when a forget lands after the pack and records no failure', async () => {
    let armed = true;
    const holder: { rig?: Rig } = {};
    const rig = createRig({
      archive: {
        readEvents: (p, id, options) => {
          if (armed) {
            armed = false;
            pendingPurge(holder.rig!, sessionId(1));
          }
          return archive.readEvents(p, id, options);
        },
      },
    });
    holder.rig = rig;
    rig.seed(2, 3);

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'stale', reason: 'CURATION_PURGE_PENDING' });
    expect(rig.requests).toHaveLength(0);
    expect(failureOf(rig).count).toBe(0);
    expect(countOf(rig, 'claims')).toBe(0);
    expect(rows(rig, 'SELECT state FROM slots')).toEqual([{ state: 'freed' }]);
  });

  it('makes no model call when the store changed after the pack and records no failure', async () => {
    let armed = true;
    const holder: { rig?: Rig } = {};
    const rig = createRig({
      archive: {
        readEvents: (p, id, options) => {
          if (armed) {
            armed = false;
            holder.rig!.raw(db => db.exec('UPDATE identity SET store_revision = store_revision + 1'));
          }
          return archive.readEvents(p, id, options);
        },
      },
    });
    holder.rig = rig;
    rig.seed(2, 3);

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'stale', reason: 'CURATION_STALE' });
    expect(rig.requests).toHaveLength(0);
    expect(failureOf(rig).count).toBe(0);
  });
});

describe('TP-96 a forget during model work makes its output stale without a batch failure', () => {
  it('stops the child on a stop request, ends the run and records no failure', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const model = hang();
    rig.script(model.behaviour);
    const stop = stopper();

    const running = rig.go({ onStop: stop.onStop });
    expect(model.started()).toBe(true);
    stop.trigger();
    const outcome = await running;

    expect(outcome).toMatchObject({ status: 'stale', reason: 'stopped' });
    expect(model.stops()).toBeGreaterThanOrEqual(1);
    expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
    expect(rig.snapshot().items).toHaveLength(0);
    expect(positions(rig, [sessionId(1), sessionId(2)])).toEqual([[3, 0, 3], [3, 0, 3]]);
    expect(countOf(rig, 'claims')).toBe(0);
  });

  // TP-95
  it('stops the child, ends stale and releases the claim when a forget records its rows while the child runs', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    const model = hang();
    rig.script(model.behaviour);

    const running = rig.go();
    expect(model.started()).toBe(true);
    expect(rig.timers.delays).toEqual([WATCHDOG_MS, PURGE_POLL_MS]);
    pendingPurge(rig, ids[0]!);
    rig.timers.fire(PURGE_POLL_MS);
    const outcome = await running;

    expect(outcome).toMatchObject({ status: 'stale', reason: 'stopped' });
    expect(model.stops()).toBeGreaterThanOrEqual(1);
    expect(countOf(rig, 'claims')).toBe(0);
    expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
    expect(rig.snapshot().items).toHaveLength(0);
  });

  it('lets the child run while no purge is pending, looks again each second, and stops looking when the run ends', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const model = hang();
    rig.script(model.behaviour);
    const stop = stopper();

    const running = rig.go({ onStop: stop.onStop });
    rig.timers.fire(PURGE_POLL_MS);
    expect(model.stops()).toBe(0);
    expect(rig.timers.delays).toEqual([WATCHDOG_MS, PURGE_POLL_MS, PURGE_POLL_MS]);
    stop.trigger();
    await running;
    const looks = rig.timers.delays.length;
    rig.timers.fire(PURGE_POLL_MS);

    expect(rig.timers.delays).toHaveLength(looks);
  });

  it('looks for a pending purge a fixed number of times and no more', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const model = hang();
    rig.script(model.behaviour);
    const stop = stopper();

    const running = rig.go({ onStop: stop.onStop });
    for (let round = 0; round < MAX_PURGE_POLLS + 5; round += 1) rig.timers.fire(PURGE_POLL_MS);
    stop.trigger();
    await running;

    expect(rig.timers.delays.filter(ms => ms === PURGE_POLL_MS)).toHaveLength(MAX_PURGE_POLLS);
    expect(model.stops()).toBeGreaterThanOrEqual(1);
  });

  it('stops the child when the pending purge cannot be read, because it cannot tell that no forget waits', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const model = hang();
    rig.script(model.behaviour);

    const running = rig.go();
    expect(model.started()).toBe(true);
    rig.raw(db => db.exec('DROP TABLE pending_purges'));
    rig.timers.fire(PURGE_POLL_MS);
    const outcome = await running;

    expect(outcome).toMatchObject({ status: 'stale', reason: 'stopped' });
    expect(model.stops()).toBeGreaterThanOrEqual(1);
  });

  it('commits nothing of a late reply when a purge is pending at the commit', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    rig.script(request => {
      pendingPurge(rig, ids[0]!);
      return answer(late => [addLesson(userCitations(late, 2))])(request);
    });

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'stale', reason: 'CURATION_PURGE_PENDING' });
    expect(rig.snapshot().items).toHaveLength(0);
    expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
    expect(positions(rig, ids)).toEqual([[3, 0, 3], [3, 0, 3]]);
  });
});

describe('TP-103 a bounded deletion drain resumes to an empty page before any model call', () => {
  it('ends a run that spent its 20 pages with no model call and finishes in the next run', async () => {
    const pages = 25;
    const listDeletions: WorkerArchive['listDeletions'] = (_p, options) => {
      const after = options.afterCursor ?? 0;
      if (after >= pages) return ok({ deletions: [], cursor: after });
      const deleted = { n: after + 1, session_id: sessionId(900 + after), deleted_at: '2026-12-15T00:00:00Z', reason: 'retention' } as const;
      return ok({ deletions: [deleted], cursor: after + 1 });
    };
    const rig = createRig({ archive: { listDeletions } });
    rig.seed(2, 3);

    const first = await rig.go();

    expect(first).toMatchObject({ status: 'idle', reason: 'draining' });
    expect(rig.tap.calls.listDeletions).toBe(20);
    expect(rig.requests).toHaveLength(0);
    expect(countOf(rig, 'claims')).toBe(0);

    rig.advance(MINUTE);
    const second = await rig.go();

    expect(second.status).toBe('committed');
    expect(rig.tap.calls.listDeletions).toBe(26);
    expect(rig.requests).toHaveLength(1);
  });
});

describe('TP-104 an idle project handles a forget tombstone on the next safe worker retry', () => {
  it('keeps the tombstone while the store is busy, records no failure and purges it on the next run', async () => {
    const rig = createRig();
    const { ids, itemId } = await withLesson(rig);
    rig.writer.remove(ids[0]!, 'forget');
    rig.advance(STAMP_WINDOW);
    const writer = new DatabaseSync(rig.dbPath);
    writer.exec('BEGIN IMMEDIATE');

    const blocked = await rig.go({ busyMs: 100 });
    writer.exec('ROLLBACK');
    writer.close();

    expect(blocked).toMatchObject({ status: 'failed', reason: 'LOCK_BUSY' });
    expect(rig.snapshot().items.map(item => item.id)).toEqual([itemId]);
    expect(failureOf(rig).count).toBe(0);
    expect(rig.requests).toHaveLength(1);

    rig.advance(MINUTE);
    const retried = await rig.go();

    expect(retried.status).toBe('idle');
    expect(rig.snapshot().items).toEqual([]);
    expect(rig.requests).toHaveLength(1);
  });
});

type FailureKind = 'environment' | 'batch' | 'busy';

const failing = (behaviour: Behaviour) => (): Rig => {
  const rig = createRig();
  rig.script(behaviour);
  return rig;
};

const FAILURES: ReadonlyArray<readonly [label: string, code: string, kind: FailureKind, make: () => Rig]> = [
  ['the archive is absent', 'NOT_FOUND', 'environment', () => createRig({ archive: { listSessions: () => err('NOT_FOUND') } })],
  ['an archive read fails', 'IO_ERROR', 'environment', () => createRig({ archive: { readEvents: () => err('IO_ERROR') } })],
  ['the store is busy', 'LOCK_BUSY', 'busy', failing(failArchive('LOCK_BUSY'))],
  ['the CLI is missing', 'NOT_FOUND', 'environment', failing(failArchive('NOT_FOUND'))],
  ['the CLI is signed out', 'CURATION_SIGNED_OUT', 'environment', failing(fail('CURATION_SIGNED_OUT'))],
  ['the usage limit is reached', 'CURATION_USAGE_LIMIT', 'environment', failing(fail('CURATION_USAGE_LIMIT'))],
  ['the content filter refuses the batch', 'CURATION_REFUSED', 'batch', failing(fail('CURATION_REFUSED'))],
  ['the turn limit is reached', 'CURATION_MAX_TURNS', 'batch', failing(fail('CURATION_MAX_TURNS'))],
  ['the child times out', 'CURATION_TIMEOUT', 'environment', failing(fail('CURATION_TIMEOUT'))],
];

describe('TP-79 a failed run keeps the delivery positions, and a busy archive adds no failure', () => {
  it.each(FAILURES)('%s', async (_label, code, kind, make) => {
    const rig = make();
    const ids = rig.seed(2, 3);

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'failed', reason: code, parked: false });
    expect(rig.snapshot(ids).sessions.map(position => position.deliverSeq)).not.toContain(3);
    expect(deliveryCursor(rig) ?? 0).toBe(0);
    expect(countOf(rig, 'parked_batches')).toBe(0);
    expect(countOf(rig, 'claims')).toBe(0);
    const failure = failureOf(rig);
    if (kind === 'busy') expect(failure).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
    if (kind === 'environment') expect(failure).toEqual({ count: 1, key: null, backoffUntilMs: T0 + HOUR });
    if (kind === 'batch') expect(failure).toMatchObject({ count: 1, backoffUntilMs: T0 + HOUR, key: expect.any(String) });
  });
});

describe('TP-81 the third failure of one batch parks its range and moves past it', () => {
  it('parks after three batch failures in a row and starts again with the next events', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    rig.script(fail('CURATION_SCHEMA'), fail('CURATION_SCHEMA'), fail('CURATION_SCHEMA'));

    expect(await rig.go()).toMatchObject({ status: 'failed', parked: false });
    rig.advance(2 * HOUR);
    expect(await rig.go()).toMatchObject({ status: 'failed', parked: false });
    expect(failureOf(rig).count).toBe(2);
    rig.advance(7 * HOUR);
    const third = await rig.go();

    expect(third).toMatchObject({ status: 'failed', reason: 'CURATION_SCHEMA', parked: true });
    expect(rows(rig, 'SELECT session_id, from_seq, to_seq, code FROM parked_batches ORDER BY session_id')).toEqual(
      ids.map(id => ({ session_id: id, from_seq: 1, to_seq: 3, code: 'CURATION_SCHEMA' })),
    );
    expect(positions(rig, ids)).toEqual([[3, 3, 0], [3, 3, 0]]);
    expect(deliveryCursor(rig)).toBe(2);
    expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
    expect(rig.requests).toHaveLength(3);
  });

  it('counts the failures of another batch from the start', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    rig.script(fail('CURATION_SCHEMA'), fail('CURATION_SCHEMA'));
    await rig.go();
    rig.advance(2 * HOUR);
    await rig.go();
    expect(failureOf(rig).count).toBe(2);

    rig.writer.capture(sessionId(1), ['A fourth rule.']);
    rig.advance(7 * HOUR);
    rig.script(fail('CURATION_SCHEMA'));
    await rig.go();

    expect(failureOf(rig).count).toBe(1);
    expect(countOf(rig, 'parked_batches')).toBe(0);
  });

  it('never parks an environment failure and caps its back-off at 24 hours', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    rig.script(fail('CURATION_TIMEOUT'), fail('CURATION_TIMEOUT'), fail('CURATION_TIMEOUT'), fail('CURATION_TIMEOUT'));
    const steps: number[] = [];

    for (const wait of [0, 2 * HOUR, 7 * HOUR, 25 * HOUR]) {
      rig.advance(wait);
      expect(await rig.go()).toMatchObject({ status: 'failed', reason: 'CURATION_TIMEOUT', parked: false });
      steps.push(failureOf(rig).backoffUntilMs - rig.time.now);
    }

    expect(steps).toEqual([HOUR, 6 * HOUR, 24 * HOUR, 24 * HOUR]);
    expect(failureOf(rig).count).toBe(3);
    expect(countOf(rig, 'parked_batches')).toBe(0);
    expect(positions(rig, ids)).toEqual([[3, 0, 3], [3, 0, 3]]);
  });

  it('refuses a run while the back-off holds and calls no model', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    rig.script(fail('CURATION_TIMEOUT'));
    await rig.go();
    rig.advance(STAMP_WINDOW);

    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'backoff' });
    expect(rig.requests).toHaveLength(1);
  });
});

describe('TP-57 the cursor stays unchanged after a timed-out child', () => {
  it('records one environment failure and keeps every position with the real child runner', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    const model = installFakeModel(rig, { mode: 'slow' }, { runMs: 1_000, killMs: 1_000 });

    const outcome = await rig.go({ curator: model.curator });

    expect(outcome).toMatchObject({ status: 'failed', reason: 'CURATION_TIMEOUT' });
    expect(positions(rig, ids)).toEqual([[3, 0, 3], [3, 0, 3]]);
    expect(deliveryCursor(rig) ?? 0).toBe(0);
    expect(failureOf(rig)).toEqual({ count: 1, key: null, backoffUntilMs: T0 + HOUR });
    expect(countOf(rig, 'claims')).toBe(0);
  });
});

describe('TP-32 logs and results never echo field values, event text or model stdout', () => {
  const fieldReply = (id: SessionId): string => JSON.stringify({
    deltas: [{
      kind: 'add', citations: [`${id}#1`],
      fields: { type: 'lesson', title: 'See https://zq-field-marker.example now', line: 'A line.', body: 'A body.', why: 'A reason.' },
    }],
  });
  const CASES: ReadonlyArray<readonly [label: string, code: string, config: (id: SessionId) => Record<string, unknown>]> = [
    ['a signed-out reply with text', 'CURATION_SIGNED_OUT', () => ({ mode: 'sign-out' })],
    ['an error envelope with a message', 'IO_ERROR', () => ({ mode: 'error-envelope' })],
    ['text that no field may hold', 'CURATION_TEXT', id => ({ mode: 'valid', reply: fieldReply(id) })],
  ];

  it.each(CASES)('%s leaves only a code in the log and in the result', async (_label, code, config) => {
    const rig = createRig();
    const [id] = rig.seed(2, 3, 'An event text zq-event-marker');
    const model = installFakeModel(rig, config(id!));

    const outcome = await rig.go({ curator: model.curator });

    expect(outcome.status).toBe('failed');
    expect(rig.errorCodes().length).toBeGreaterThan(0);
    const shown = `${rig.errorText()}${JSON.stringify(outcome)}`;
    for (const marker of ['synthetic-marker', 'zq-field-marker', 'zq-event-marker']) expect(shown).not.toContain(marker);
    expect(outcome.reason).toBe(code);
    expect(rig.errorCodes()).toContain(code);
  });
});

interface LessonCase {
  readonly id: string;
  readonly sessions: ReadonlyArray<readonly string[]>;
  readonly reply: ReadonlyArray<{ readonly kind: 'add'; readonly cite: ReadonlyArray<readonly [number, number]>; readonly fields: Record<string, string> }>;
  readonly expect: { readonly result: 'lesson' | 'candidate' | 'no-delta'; readonly type?: string };
}

const LESSONS: { readonly cases: readonly LessonCase[] } = JSON.parse(
  readFileSync(new URL('./fixtures/lessons/known-lessons.json', import.meta.url), 'utf8'),
);

describe('AC-20 the known lessons are found and the one-off noise stays out of the active items', () => {
  it.each(LESSONS.cases.map(entry => [entry.id, entry] as const))('%s', async (_id, entry) => {
    const rig = createRig();
    entry.sessions.forEach((texts, index) => rig.writer.capture(sessionId(index + 1), texts));
    const deltas = entry.reply.map(({ kind, cite: cited, fields }) => ({
      kind, fields, citations: cited.map(([session, seq]) => `${sessionId(session + 1)}#${seq}`),
    }));
    const model = installFakeModel(rig, { mode: 'valid', reply: JSON.stringify({ deltas }) });

    const outcome = await rig.go({ curator: model.curator });

    expect(outcome).toMatchObject({ status: 'committed', deltas: entry.reply.length });
    expect(model.dump()?.stdin).toContain(entry.sessions[0]?.[0]);
    const items = rig.snapshot().items;
    if (entry.expect.result === 'no-delta') {
      expect(items).toEqual([]);
      expect(deliveryCursor(rig)).toBe(entry.sessions.length);
      return;
    }
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      state: entry.expect.result === 'lesson' ? 'active' : 'candidate',
      fields: { type: entry.expect.type, title: entry.reply[0]?.fields.title },
    });
  });
});

interface Sink {
  readonly archive: Partial<WorkerArchive>;
  /** Every input that the archive got, also the ones that it refused. */
  readonly calls: FeedbackInput[];
}

/** An archive feedback writer. The nth call fails with the nth code of `codes`, and succeeds when there is none. */
function feedbackSink(codes: ReadonlyArray<ErrorCode | undefined> = []): Sink {
  const calls: FeedbackInput[] = [];
  const appendFeedback: WorkerArchive['appendFeedback'] = async (_p, input) => {
    const code = codes[calls.length];
    calls.push(input);
    await Promise.resolve();
    return code === undefined ? ok({ id: `fb-${calls.length}` }) : err(code);
  };
  return { archive: { appendFeedback }, calls };
}

/** Two more events in each session, then one run whose model applies the item in one session and contradicts it in the other. */
async function signalRun(rig: Rig, ids: readonly SessionId[], itemId: ItemId): Promise<void> {
  for (const id of ids) rig.writer.capture(id, ['A new rule.', 'Another new rule.', 'A third new rule.']);
  rig.advance(STAMP_WINDOW);
  rig.script(answer(() => [applied(itemId, [cite(ids[0]!, 4)]), contradicted(itemId, [cite(ids[1]!, 4)])]));
  await rig.go();
}

const outboxOf = (rig: Rig): Array<Record<string, unknown>> => rows(rig, 'SELECT kind, session_id, attempts FROM outbox ORDER BY id');

/** Commit the given writes at generation 1 with the store API, as another process would. */
function storeWrites(rig: Rig, plan: Partial<CommitPlan>): void {
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(commitPlan(store, { nowMs: rig.time.now, guard: { generation: 1 }, ...plan }, LIMIT));
  } finally {
    closeStore(store);
  }
}

describe('TP-84 each item, session and signal kind has one durable key across the outbox acknowledgement', () => {
  it('queues a signal once and never again after the archive took it', async () => {
    const sink = feedbackSink();
    const rig = createRig({ archive: sink.archive });
    const { ids, itemId } = await withLesson(rig);

    await signalRun(rig, ids, itemId);

    expect(sink.calls.map(call => [call.kind, call.session_id, call.item_id])).toEqual([
      ['item_applied', ids[0], itemId], ['item_contradicted', ids[1], itemId],
    ]);
    expect(countOf(rig, 'signal_keys')).toBe(2);
    expect(countOf(rig, 'outbox')).toBe(0);

    rig.writer.capture(ids[0]!, ['Rule one.', 'Rule two.', 'Rule three.', 'Rule four.', 'Rule five.']);
    rig.advance(STAMP_WINDOW);
    rig.script(answer(() => [applied(itemId, [cite(ids[0]!, 7)])]));
    await rig.go();

    expect(sink.calls).toHaveLength(2);
    expect(countOf(rig, 'signal_keys')).toBe(2);
    expect(countOf(rig, 'outbox')).toBe(0);
    expect(rows(rig, 'SELECT op FROM ops ORDER BY id').map(row => row.op)).toEqual(['add', 'applied', 'contradicted', 'applied']);
  });
});

describe('TP-85 awaited feedback keeps busy, untrusted or inactive rows and stops the drain without a batch failure', () => {
  it.each(['LOCK_BUSY', 'UNTRUSTED_FILE'] as const)('keeps both rows on %s, stops after the first call and sends them in the next run', async code => {
    const sink = feedbackSink([code]);
    const rig = createRig({ archive: sink.archive });
    const { ids, itemId } = await withLesson(rig);

    await signalRun(rig, ids, itemId);

    expect(sink.calls).toHaveLength(1);
    expect(outboxOf(rig)).toEqual([
      { kind: 'item_applied', session_id: ids[0], attempts: 0 }, { kind: 'item_contradicted', session_id: ids[1], attempts: 0 },
    ]);
    expect(failureOf(rig).count).toBe(0);
    expect(rig.snapshot().items).toHaveLength(1);

    rig.advance(STAMP_WINDOW);
    const retry = await rig.go();

    expect(retry).toMatchObject({ status: 'idle', feedbackSent: 2 });
    expect(sink.calls).toHaveLength(3);
    expect(countOf(rig, 'outbox')).toBe(0);
  });

  it('keeps both rows on NOT_ACTIVE, ends the run and counts no attempt and no failure', async () => {
    const sink = feedbackSink(['NOT_ACTIVE']);
    const rig = createRig({ archive: sink.archive });
    const { ids, itemId } = await withLesson(rig);

    await signalRun(rig, ids, itemId);

    expect(sink.calls).toHaveLength(1);
    expect(outboxOf(rig).map(row => row.attempts)).toEqual([0, 0]);
    expect(failureOf(rig).count).toBe(0);
    expect(countOf(rig, 'claims')).toBe(0);
  });

  it('counts one attempt on another error, keeps the row and stops', async () => {
    const sink = feedbackSink(['IO_ERROR']);
    const rig = createRig({ archive: sink.archive });
    const { ids, itemId } = await withLesson(rig);

    await signalRun(rig, ids, itemId);

    expect(sink.calls).toHaveLength(1);
    expect(outboxOf(rig).map(row => row.attempts)).toEqual([1, 0]);
    expect(failureOf(rig).count).toBe(0);
  });
});

describe('TP-86 a run sends at most 20 rows and keeps each row until its success', () => {
  const queue = (rig: Rig, itemId: ItemId, count: number): void => storeWrites(rig, {
    signals: Array.from({ length: count }, (_, index) => (
      { itemId, sessionId: sessionId(100 + index), kind: 'applied' as const, citation: null, note: '' }
    )),
  });

  it('sends 20 rows in a run and the rest in the next run', async () => {
    const sink = feedbackSink();
    const rig = createRig({ archive: sink.archive });
    const { itemId } = await withLesson(rig);
    queue(rig, itemId, 25);

    rig.advance(STAMP_WINDOW);
    expect(await rig.go()).toMatchObject({ feedbackSent: 20 });
    expect(sink.calls).toHaveLength(20);
    expect(countOf(rig, 'outbox')).toBe(5);

    rig.advance(STAMP_WINDOW);
    expect(await rig.go()).toMatchObject({ feedbackSent: 5 });
    expect(sink.calls).toHaveLength(25);
    expect(countOf(rig, 'outbox')).toBe(0);
  });

  it('removes a row only after its call succeeded', async () => {
    const sink = feedbackSink([undefined, undefined, 'IO_ERROR']);
    const rig = createRig({ archive: sink.archive });
    const { itemId } = await withLesson(rig);
    queue(rig, itemId, 5);

    rig.advance(STAMP_WINDOW);
    const outcome = await rig.go();

    expect(outcome.feedbackSent).toBe(2);
    expect(sink.calls).toHaveLength(3);
    expect(outboxOf(rig).map(row => row.attempts)).toEqual([1, 0, 0]);
  });
});

describe('TP-87 a repeat of a delivered row creates no second local signal key', () => {
  it('sends the row again after a lost acknowledgement and keeps one key', async () => {
    const sink = feedbackSink(['IO_ERROR']);
    const rig = createRig({ archive: sink.archive });
    const { ids, itemId } = await withLesson(rig);
    for (const id of ids) rig.writer.capture(id, ['A new rule.', 'Another new rule.', 'A third new rule.']);
    rig.advance(STAMP_WINDOW);
    rig.script(answer(() => [applied(itemId, [cite(ids[0]!, 4)])]));
    await rig.go();
    expect(countOf(rig, 'outbox')).toBe(1);
    expect(countOf(rig, 'signal_keys')).toBe(1);

    rig.advance(STAMP_WINDOW);
    await rig.go();

    expect(sink.calls.map(call => call.session_id)).toEqual([ids[0], ids[0]]);
    expect(countOf(rig, 'outbox')).toBe(0);
    expect(countOf(rig, 'signal_keys')).toBe(1);
  });
});

describe('the commit of a model reply', () => {
  it('stores new items with their evidence, an op for each delta and the failure state reset', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    rig.script(answer(() => [addLesson([cite(ids[0]!, 1), cite(ids[1]!, 2)], 'Use the real store')]));

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'committed', mode: 'extract', deltas: 1 });
    const [item] = rig.snapshot().items;
    expect(item).toMatchObject({ state: 'active', fields: { type: 'lesson', title: 'Use the real store' } });
    expect(item?.id).toMatch(/^use-the-real-store-[a-z0-9]{12}$/);
    expect(rows(rig, 'SELECT op, from_state, to_state FROM ops')).toEqual([{ op: 'add', from_state: null, to_state: 'active' }]);
    expect(rows(rig, 'SELECT session_id, seq FROM item_sources ORDER BY session_id')).toEqual([
      { session_id: ids[0], seq: 1 }, { session_id: ids[1], seq: 2 },
    ]);
    expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
  });

  it('keeps a lesson from one session a candidate', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    rig.script(answer(() => [addLesson([cite(ids[0]!, 1), cite(ids[0]!, 2)])]));

    await rig.go();

    expect(rig.snapshot().items[0]?.state).toBe('candidate');
  });

  it('stores an automatic addition as a candidate when its active places are full', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    storeWrites(rig, {
      items: Array.from({ length: 10 }, (_, index) => put(`lesson${index}`, 'lesson', `Line ${index}.`)),
      budget: { maintenanceMs: T0, lastReviewMs: T0 },
    });
    rig.script(answer(() => [addLesson([cite(ids[0]!, 1), cite(ids[1]!, 1)], 'Wait for space')]));

    expect(await rig.go()).toMatchObject({ status: 'committed' });
    expect(rig.snapshot().items.find(item => item.fields.title === 'Wait for space')?.state).toBe('candidate');
  });

  it.each(['add', 'supersede'] as const)('skips a full candidate %s and commits the rest of the reply', async kind => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    const original = put('original', 'lesson', 'Keep the original.');
    storeWrites(rig, {
      items: [original, ...Array.from({ length: 50 }, (_, index) => put(`pending${index}`, 'lesson', `Line ${index}.`,
        { state: 'candidate', activeSinceMs: null }))],
      budget: { maintenanceMs: T0, lastReviewMs: T0 },
    });
    const skipped = addLesson([cite(ids[1]!, 1)], 'No candidate place');
    if (skipped.kind !== 'add') throw new Error('The helper makes an add delta');
    rig.script(answer(() => [
      kind === 'add' ? skipped : { ...skipped, kind, itemId: itemId('original') },
      addLesson([cite(ids[0]!, 1), cite(ids[1]!, 1)], 'Still store this'),
    ]));

    expect(await rig.go()).toMatchObject({ status: 'committed', reason: 'committed' });
    const { items } = rig.snapshot();
    expect(items).toHaveLength(52);
    expect(items.find(item => item.id === itemId('original'))).toMatchObject({
      state: 'active', sources: [{ sessionId: ids[0], gone: false }],
    });
    expect(items.find(item => item.fields.title === 'No candidate place')).toBeUndefined();
    expect(items.find(item => item.fields.title === 'Still store this')?.state).toBe('active');
    expect(rows(rig, 'SELECT op, item_id, to_state FROM ops ORDER BY id')).toEqual([
      { op: 'candidate-full', item_id: null, to_state: null },
      { op: 'add', item_id: expect.any(String), to_state: 'active' },
    ]);
    expect(positions(rig, ids).map(([, delivered]) => delivered)).toEqual([3, 3]);
    expect(failureOf(rig).count).toBe(0);
  });

  it('supersedes an active item with a replacement and records one op', async () => {
    const rig = createRig();
    const { ids, itemId } = await withLesson(rig);
    for (const id of ids) rig.writer.capture(id, ['A new rule.', 'Another new rule.', 'A third new rule.']);
    rig.advance(STAMP_WINDOW);
    const replacement = addLesson([cite(ids[0]!, 4), cite(ids[1]!, 4)], 'A better rule');
    if (replacement.kind !== 'add') throw new Error('The helper makes an add delta');
    rig.script(answer(() => [{ kind: 'supersede', itemId, citations: replacement.citations, fields: replacement.fields }]));

    await rig.go();

    const byState = Object.fromEntries(rig.snapshot().items.map(item => [item.state, item.fields.title]));
    expect(byState).toEqual({ deprecated: expect.any(String), active: 'A better rule' });
    expect(rows(rig, 'SELECT op, from_state, to_state FROM ops ORDER BY id').at(-1))
      .toEqual({ op: 'supersede', from_state: 'active', to_state: 'deprecated' });
  });

  it('leaves out a note that the spawn step refuses, commits the others and logs the check', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    const fields = {
      type: 'lesson', title: 'Use real stores', line: 'Use a real store in tests.', body: 'A mock hides faults.', why: 'A mock passed.',
    };
    const model = installFakeModel(rig, { mode: 'valid', reply: JSON.stringify({ deltas: [
      { kind: 'add', citations: [`${ids[0]}#1`, `${ids[1]}#1`], fields },
      { kind: 'retire', itemId: 'ghost-abc123def456', citations: [`${ids[0]}#2`], reason: 'It is no longer true.' },
    ] }) });

    const outcome = await rig.go({ curator: model.curator });

    expect(outcome).toMatchObject({ status: 'committed', deltas: 1 });
    expect(rig.snapshot().items).toHaveLength(1);
    const calls = readFileSync(join(rig.project.curationDir, NAMES.curatorCallLog), 'utf8').trimEnd().split('\n');
    expect(calls.map(line => JSON.parse(line) as unknown)).toMatchObject([
      { code: 'ok', leftOut: 1, reasons: [{ check: 'note-unknown', field: 'itemId' }] },
    ]);
  });

  it('stops the whole step on a note for an item that is not in the store, and records a batch failure', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    const ghost = good(parseItemId('ghost-abc123def456'));
    rig.script(answer(() => [
      addLesson([cite(ids[0]!, 1), cite(ids[1]!, 1)]),
      { kind: 'retire', itemId: ghost, citations: [cite(ids[0]!, 2)], reason: 'It is no longer true.' },
    ]));

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'failed', reason: 'CURATION_SCHEMA' });
    expect(rig.snapshot().items).toEqual([]);
    expect(countOf(rig, 'ops')).toBe(0);
    expect(positions(rig, ids)).toEqual([[3, 0, 3], [3, 0, 3]]);
    expect(failureOf(rig).count).toBe(1);
  });

  it('writes the index file after a commit that changed items', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    rig.script(answer(() => [addLesson([cite(ids[0]!, 1), cite(ids[1]!, 1)], 'Show me in the index')]));

    await rig.go();

    expect(readFileSync(join(rig.project.curationDir, INDEX_FILE), 'utf8')).toContain('Show me in the index');
  });

  it('keeps the commit and logs a code when the index file cannot be written', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    mkdirSync(join(rig.project.curationDir, INDEX_FILE));
    rig.script(answer(() => [addLesson([cite(ids[0]!, 1), cite(ids[1]!, 1)])]));

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'committed', deltas: 1 });
    expect(rig.snapshot().items).toHaveLength(1);
    expect(rig.errorCodes()).toHaveLength(1);
  });

  it('raises the review flag when the active items cross the threshold', async () => {
    const rig = createRig();
    const ids = rig.seed(2, 3);
    storeWrites(rig, {
      items: Array.from({ length: 7 }, (_, index) => put(`lesson${index}`, 'lesson', `Line ${index}.`)),
      budget: { maintenanceMs: T0 - DAY, lastReviewMs: T0 - DAY },
    });
    rig.script(answer(() => [addLesson([cite(ids[0]!, 1), cite(ids[1]!, 1)])]));

    await rig.go();

    expect(rig.snapshot().budgets.reviewDue).toBe(true);
  });
});

describe('a note that the commit step refuses', () => {
  const RECENT = { maintenanceMs: T0, lastReviewMs: T0 };
  const BAD_SEQ = 99;
  /** The evidence rule names the citations. The other rules name no field. */
  const reasonOf = (check: string): unknown => (check === 'rule-evidence' ? { check, field: 'citations' } : { check });
  const secondLine = (code: string, leftOut: number, checks: readonly string[]): unknown =>
    ({ at: new Date(T0).toISOString(), step: 'commit', code, leftOut, reasons: checks.map(reasonOf) });
  const commitLine = (leftOut: number, ...checks: string[]): unknown => secondLine('ok', leftOut, checks);
  const callLog = (rig: Rig): unknown[] => {
    const path = join(rig.project.curationDir, NAMES.curatorCallLog);
    return existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as unknown) : [];
  };
  /** One string for each stored item, so that a change of any of them shows. */
  const itemRows = (rig: Rig): string[] => rows(rig, 'SELECT id, state, revision FROM items ORDER BY id')
    .map(row => `${row.id} ${row.state} ${row.revision}`);
  const stateOf = (rig: Rig, slug: string): unknown => rows(rig, 'SELECT state FROM items WHERE id = ?', itemId(slug))[0]?.state;
  const opNames = (rig: Rig): unknown[] => rows(rig, 'SELECT op FROM ops ORDER BY id').map(row => row.op);
  const kept = (ids: readonly SessionId[]): CuratorDelta => addLesson([cite(ids[0]!, 1), cite(ids[1]!, 1)], 'Keep this one');
  const unsent = (ids: readonly SessionId[]): CuratorDelta => addLesson([cite(ids[0]!, BAD_SEQ)], 'Cites nothing sent');
  const oneSession = (ids: readonly SessionId[], label: string): CuratorDelta => addLesson([cite(ids[0]!, 1)], label);
  const retire = (slug: string, ids: readonly SessionId[]): CuratorDelta =>
    ({ kind: 'retire', itemId: itemId(slug), citations: [cite(ids[0]!, 1)], reason: 'It is no longer true.' });
  const replace = (slug: string, ids: readonly SessionId[]): CuratorDelta => {
    const added = oneSession(ids, `Instead of ${slug}`);
    if (added.kind !== 'add') throw new Error('The helper makes an add delta');
    return { kind: 'supersede', itemId: itemId(slug), citations: added.citations, fields: added.fields };
  };
  const candidates = (count: number): ItemWrite[] => Array.from({ length: count }, (_, index) =>
    put(`pending${index}`, 'lesson', `Line ${index}.`, { state: 'candidate', activeSinceMs: null }));
  const active = (slug: string, over: Parameters<typeof put>[3] = {}): ItemWrite => put(slug, 'lesson', `Keep ${slug}.`, over);

  /** An item with 20 source sessions. It has room for the first session of the rig, but not for the second. */
  const wide = (): ItemWrite => {
    const sources = [1, ...Array.from({ length: 19 }, (_, index) => index + 10)].map(index => ({ sessionId: sessionId(index), gone: false }));
    return { kind: 'put', item: ruleItem('wide', 'lesson', 'Keep wide.', { sources }),
      evidence: sources.map(source => ({ sessionId: source.sessionId, seq: 1 })) };
  };

  /** A rig with two sessions and these items, and no maintenance or review due. */
  function rigWith(items: readonly ItemWrite[]): { readonly rig: Rig; readonly ids: readonly SessionId[] } {
    const rig = createRig({ recordUsage: false });
    const ids = rig.seed(2, 3);
    storeWrites(rig, { items, budget: RECENT });
    return { rig, ids };
  }

  type Case = readonly [code: string, check: string, items: () => ItemWrite[], note: (ids: readonly SessionId[]) => CuratorDelta];
  const CASES: readonly Case[] = [
    ['CURATION_EVIDENCE', 'rule-evidence', () => [], unsent],
    ['CURATION_TRANSITION', 'rule-state', () => [active('waiting', { state: 'candidate', activeSinceMs: null })],
      ids => applied(itemId('waiting'), [cite(ids[0]!, 1)])],
    ['CURATION_PINNED', 'rule-pinned', () => [active('fixed', { pinned: true })], ids => retire('fixed', ids)],
    ['CURATION_LIMIT', 'rule-limit', () => [wide()], ids => applied(itemId('wide'), [cite(ids[1]!, 1)])],
    ['CURATION_CANDIDATE_FULL', 'rule-full', () => candidates(50), ids => oneSession(ids, 'No candidate place')],
  ];

  it.each(CASES)('saves the good note beside a note with %s and logs %s', async (code, check, items, note) => {
    const { rig, ids } = rigWith(items());
    const before = itemRows(rig);
    rig.script(answer(() => [note(ids), kept(ids)]));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    const after = itemRows(rig);
    expect(after).toHaveLength(before.length + 1);
    expect(after.filter(row => !row.startsWith('keep-this-one-')).join()).toBe(before.join());
    expect(opNames(rig)).toEqual(code === 'CURATION_CANDIDATE_FULL' ? ['candidate-full', 'add'] : ['add']);
    expect(callLog(rig)).toEqual([commitLine(1, check)]);
    expect(positions(rig, ids).map(([, delivered]) => delivered)).toEqual([3, 3]);
    expect(failureOf(rig).count).toBe(0);
  });

  it('does not send a partly saved batch to the model again', async () => {
    const { rig, ids } = rigWith([]);
    rig.script(answer(() => [kept(ids), unsent(ids)]));
    await rig.go();
    rig.advance(DAY);

    await rig.go();

    expect(rig.requests).toHaveLength(1);
  });

  it('leaves out the retire of a merge whose replacement is refused, so a later note still fits the item', async () => {
    const { rig, ids } = rigWith([active('first'), active('fixed', { pinned: true })]);
    rig.script(answer(() => [retire('first', ids), replace('fixed', ids), applied(itemId('first'), [cite(ids[0]!, 2)])]));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(countOf(rig, 'items')).toBe(2);
    expect([stateOf(rig, 'first'), stateOf(rig, 'fixed')]).toEqual(['active', 'active']);
    expect(opNames(rig)).toEqual(['applied']);
    expect(callLog(rig)).toEqual([commitLine(2, 'note-linked', 'rule-pinned')]);
  });

  it('leaves out the replacement of a merge whose retire is refused', async () => {
    const { rig, ids } = rigWith([active('first'), active('other')]);
    const badRetire = { ...retire('first', ids), citations: [cite(ids[0]!, BAD_SEQ)] };
    rig.script(answer(() => [badRetire, replace('other', ids), kept(ids)]));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(countOf(rig, 'items')).toBe(3);
    expect([stateOf(rig, 'first'), stateOf(rig, 'other')]).toEqual(['active', 'active']);
    expect(opNames(rig)).toEqual(['add']);
    expect(callLog(rig)).toEqual([commitLine(2, 'rule-evidence', 'note-linked')]);
  });

  it('saves a merge beside an add that finds no candidate place', async () => {
    const { rig, ids } = rigWith([...candidates(50), active('first'), active('other')]);
    const merge = kept(ids);
    if (merge.kind !== 'add') throw new Error('The helper makes an add delta');
    rig.script(answer(() => [
      { kind: 'supersede', itemId: itemId('first'), citations: merge.citations, fields: merge.fields },
      retire('other', ids), oneSession(ids, 'No candidate place'),
    ]));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect([stateOf(rig, 'first'), stateOf(rig, 'other')]).toEqual(['deprecated', 'retired']);
    expect(rows(rig, "SELECT state FROM items WHERE title = 'Keep this one'")).toEqual([{ state: 'active' }]);
    expect(callLog(rig)).toEqual([commitLine(1, 'rule-full')]);
  });

  it('plans again from the start, so a note fits the candidate place of a note that was left out', async () => {
    const { rig, ids } = rigWith([...candidates(49), active('first'), active('fixed', { pinned: true })]);
    rig.script(answer(() => [replace('first', ids), retire('fixed', ids), oneSession(ids, 'Fits now')]));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(stateOf(rig, 'first')).toBe('active');
    expect(rows(rig, "SELECT state FROM items WHERE title = 'Fits now'")).toEqual([{ state: 'candidate' }]);
    expect(countOf(rig, 'items')).toBe(52);
    expect(opNames(rig)).toEqual(['add']);
    expect(callLog(rig)).toEqual([commitLine(2, 'note-linked', 'rule-pinned')]);
  });

  type Refused = readonly [
    title: string, code: string, checks: readonly string[], items: () => ItemWrite[], notes: (ids: readonly SessionId[]) => CuratorDelta[],
  ];
  const ALL_REFUSED: readonly Refused[] = [
    ['with the code of the first note', 'CURATION_PINNED', ['rule-pinned', 'rule-evidence'], () => [active('fixed', { pinned: true })],
      ids => [retire('fixed', ids), unsent(ids)]],
    ['with the code of the first note that needed no place', 'CURATION_EVIDENCE', ['rule-full', 'rule-evidence'], () => candidates(50),
      ids => [oneSession(ids, 'No candidate place'), unsent(ids)]],
  ];

  it.each(ALL_REFUSED)('fails the step when no note is left, %s', async (_title, code, checks, items, notes) => {
    const { rig, ids } = rigWith(items());
    const before = itemRows(rig);
    rig.script(answer(() => notes(ids)));

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: code });

    expect(itemRows(rig).join()).toBe(before.join());
    expect(countOf(rig, 'ops')).toBe(0);
    expect(positions(rig, ids)).toEqual([[3, 0, 3], [3, 0, 3]]);
    expect(failureOf(rig).count).toBe(1);
    expect(callLog(rig)).toEqual([secondLine(code, 2, checks)]);
  });

  it.each(['2.1.353', '2.1.354'])('says in the log, status and doctor why no note of an answer was saved (%s)', async version => {
    const { rig, ids } = rigWith([active('fixed', { pinned: true })]);
    const model = installFakeModel(rig, { mode: 'valid', version: `${version} (Claude Code)`, reply: JSON.stringify({ deltas: [
      { kind: 'retire', itemId: itemId('fixed'), citations: [`${ids[0]}#1`], reason: 'It is no longer true.' },
    ] }) });

    expect(await rig.go({ curator: model.curator })).toMatchObject({ status: 'failed', reason: 'CURATION_PINNED' });

    expect(callLog(rig)).toMatchObject([
      { code: 'ok' }, { step: 'commit', code: 'CURATION_PINNED', leftOut: 1, reasons: [{ check: 'rule-pinned' }] },
    ]);
    expect(curatorNotice(rig.project.project, archive))
      .toBe('The last curator call failed: CURATION_PINNED. The answer was refused: the item is pinned. Run archive doctor.');
    expect(readCuratorCalls(rig.project.project, archive)).toMatchObject({
      ok: true, value: { curator: 'CURATION_PINNED', lastAnswer: 'refused: the item is pinned', days: [{ calls: 1 }] },
    });
    expect(failureOf(rig).count).toBe(1);
  });

  /** An active item, one more event that the assistant wrote, and a fake model whose answer holds `notes` of them. */
  function assistantCase(notes: (ids: readonly SessionId[], reinforce: unknown) => readonly unknown[]) {
    const { rig, ids } = rigWith([active('first')]);
    rig.writer.capture(ids[0]!, [{ text: 'The rule held in this run.', kind: 'assistant' }]);
    const reinforce = { kind: 'reinforce', itemId: itemId('first'), citations: [`${ids[0]}#4`] };
    const model = installFakeModel(rig, { mode: 'valid', reply: JSON.stringify({ deltas: notes(ids, reinforce) }) });
    return { rig, curator: model.curator };
  }

  it('saves an add beside a reinforce that cites only an assistant event', async () => {
    const { rig, curator } = assistantCase((ids, reinforce) => [{
      kind: 'add', citations: [`${ids[0]}#1`, `${ids[1]}#1`],
      fields: { type: 'lesson', title: 'Keep this one', line: 'Keep it.', body: 'The user asked for it.', why: 'It came up twice.' },
    }, reinforce]);

    expect(await rig.go({ curator })).toMatchObject({ status: 'committed' });

    expect(countOf(rig, 'items')).toBe(2);
    expect(opNames(rig)).toEqual(['add']);
    expect(callLog(rig)).toMatchObject([{ code: 'ok' }, commitLine(1, 'rule-evidence') as object]);
  });

  it('shows a failure in the log, status and doctor when the answer is only that reinforce', async () => {
    const { rig, curator } = assistantCase((_ids, reinforce) => [reinforce]);
    const why = 'citations: the evidence is too weak for this change';

    expect(await rig.go({ curator })).toMatchObject({ status: 'failed', reason: 'CURATION_EVIDENCE' });

    expect(callLog(rig)).toMatchObject([{ code: 'ok' }, secondLine('CURATION_EVIDENCE', 1, ['rule-evidence']) as object]);
    expect(curatorNotice(rig.project.project, archive))
      .toBe(`The last curator call failed: CURATION_EVIDENCE. The answer was refused: ${why}. Run archive doctor.`);
    expect(good(doctor(rig.project.project, {
      archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock,
      env: () => startEnv(rig.project), version: () => ok('2.1.300'),
    }))).toMatchObject({ curator: 'CURATION_EVIDENCE', lastAnswer: `refused: ${why}` });
    expect(failureOf(rig).count).toBe(1);
  });

  it('commits and logs when every note only needed a candidate place', async () => {
    const { rig, ids } = rigWith(candidates(50));
    rig.script(answer(() => [oneSession(ids, 'No place one'), oneSession(ids, 'No place two')]));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(opNames(rig)).toEqual(['candidate-full', 'candidate-full']);
    expect(callLog(rig)).toEqual([commitLine(2, 'rule-full', 'rule-full')]);
  });

  const OLDER = 'the evidence is older than the note';

  /**
   * An active note that rests on the two sessions of the rig, and a third session whose messages are older than
   * theirs. `patch` changes that note from the third session.
   */
  function olderCase(more: readonly ItemWrite[] = []) {
    const { rig, ids } = rigWith(more);
    const sources = ids.map(id => ({ sessionId: id, gone: false }));
    storeWrites(rig, {
      items: [{ kind: 'put', item: ruleItem('held', 'lesson', 'Keep held.', { sources }), evidence: ids.map(id => cite(id, 1)) }],
    });
    const late = sessionId(3);
    rig.writer.capture(late, Array.from({ length: 5 }, (_, at) => ({ text: `Old rule ${at + 1}.`, at: '2026-12-13T00:00:00Z' })));
    const patch: CuratorDelta = { kind: 'patch', itemId: itemId('held'), citations: [cite(late, 1)], fields: { line: 'An old line.' } };
    return { rig, ids: [...ids, late], patch };
  }

  it.each([
    ['and no other note', false],
    ['beside a good note', true],
  ])('leaves out a change from an older message %s, with one call and no wait', async (_title, beside) => {
    const { rig, ids, patch } = olderCase();
    rig.script(answer(() => (beside ? [patch, kept(ids)] : [patch])));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(stateOf(rig, 'held')).toBe('active');
    expect(rows(rig, 'SELECT line FROM items WHERE id = ?', itemId('held'))).toEqual([{ line: 'Keep held.' }]);
    expect(countOf(rig, 'items')).toBe(beside ? 2 : 1);
    expect(positions(rig, ids).map(([, delivered]) => delivered)).toEqual([3, 3, 5]);
    expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
    expect(callLog(rig)).toEqual([commitLine(1, 'rule-older')]);
    rig.advance(DAY);
    await rig.go();
    expect(rig.requests).toHaveLength(1);
  });

  it('says in the notice that the evidence of a left-out change is older than the note', async () => {
    const { rig, ids } = olderCase();
    const model = installFakeModel(rig, { mode: 'valid', reply: JSON.stringify({ deltas: [
      { kind: 'patch', itemId: itemId('held'), citations: [`${ids[2]}#1`], fields: { line: 'An old line.' } },
    ] }) });

    expect(await rig.go({ curator: model.curator })).toMatchObject({ status: 'committed' });

    expect(curatorNotice(rig.project.project, archive)).toBe(`The last curator call left out 1 note: ${OLDER}.`);
  });

  it('still fails an answer with a note of another refusal beside an older change', async () => {
    const { rig, patch, ids } = olderCase([active('waiting', { state: 'candidate', activeSinceMs: null })]);
    rig.script(answer(() => [patch, applied(itemId('waiting'), [cite(ids[0]!, 1)])]));

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: 'CURATION_TRANSITION' });

    expect(failureOf(rig).count).toBe(1);
    expect(positions(rig, ids).map(([, delivered]) => delivered)).toEqual([0, 0, 0]);
    expect(callLog(rig)).toEqual([secondLine('CURATION_TRANSITION', 2, ['rule-older', 'rule-state'])]);
  });

  it('ends a review that retires a note whose messages it did not send, with one call and no wait', async () => {
    const { rig, ids } = rigWith([active('seen')]);
    storeWrites(rig, {
      items: [{
        kind: 'put', item: ruleItem('hidden', 'lesson', 'Keep hidden.', { sources: [{ sessionId: ids[1]!, gone: false }] }),
        evidence: [cite(ids[1]!, BAD_SEQ)],
      }],
      budget: { reviewDue: true },
    });
    rig.script(answer(() => [retire('hidden', ids)]));

    expect(await rig.go()).toMatchObject({ status: 'committed', mode: 'review' });

    expect(stateOf(rig, 'hidden')).toBe('active');
    expect(rig.requests).toHaveLength(1);
    expect(rig.snapshot().budgets).toMatchObject({ reviewDue: false, lastReviewMs: T0, failureCount: 0, backoffUntilMs: 0 });
    expect(callLog(rig)).toEqual([commitLine(1, 'rule-unseen')]);
  });

  /** A session with five messages of this hour of 16 December, two days after the messages that the note rests on. */
  function speakAt(rig: Rig, index: number, hour: string): SessionId {
    const id = sessionId(index);
    rig.writer.capture(id, Array.from({ length: 5 }, (_, at) => ({ text: `Spaces rule ${at + 1}.`, at: `2026-12-16T${hour}:00:00Z` })));
    return id;
  }

  /** The change that a session asks for with its first message. */
  const change = (kind: 'contradicted' | 'retire', session: SessionId): CuratorDelta =>
    (kind === 'retire' ? retire('held', [session]) : contradicted(itemId('held'), [cite(session, 1)]));
  const signalCount = (rig: Rig): number => countOf(rig, `signals WHERE kind = 'contradicted'`);

  it.each(['contradicted', 'retire'] as const)('takes a %s from an earlier message that was captured after a contradiction', async kind => {
    const { rig } = olderCase();
    const later = speakAt(rig, 4, '11');
    rig.script(answer(() => [change('contradicted', later)]));
    expect(await rig.go()).toMatchObject({ status: 'committed' });
    const earlier = speakAt(rig, 5, '09');
    rig.script(answer(() => [change(kind, earlier)]));
    rig.advance(STAMP_WINDOW);

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(callLog(rig)).toEqual([]);
    expect(signalCount(rig)).toBe(kind === 'retire' ? 1 : 2);
    rig.advance(8 * DAY);
    await rig.go();
    expect(stateOf(rig, 'held')).toBe('retired');
  });

  it.each(['contradicted', 'retire'] as const)('takes a %s from an earlier message after a contradiction of the same answer', async kind => {
    const { rig } = olderCase();
    const later = speakAt(rig, 4, '11');
    const earlier = speakAt(rig, 5, '09');
    rig.script(answer(() => [change('contradicted', later), change(kind, earlier)]));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(callLog(rig)).toEqual([]);
    expect(signalCount(rig)).toBe(kind === 'retire' ? 1 : 2);
    expect(stateOf(rig, 'held')).toBe(kind === 'retire' ? 'retired' : 'active');
  });

  type Damaged = readonly [title: string, items: () => ItemWrite[], notes: (ids: readonly SessionId[]) => CuratorDelta[]];
  const DAMAGED: readonly Damaged[] = [
    ['after a good note', () => [], ids => [kept(ids), applied(itemId('broken'), [cite(ids[0]!, 1)])]],
    ['after a refused note', () => [active('fixed', { pinned: true })],
      ids => [retire('fixed', ids), applied(itemId('broken'), [cite(ids[0]!, 1)])]],
  ];

  it.each(DAMAGED)('stops the whole step on a store error %s', async (_title, items, notes) => {
    const { rig, ids } = rigWith([...items(), active('broken', { state: 'retired', activeSinceMs: null })]);
    const stored = countOf(rig, 'items');
    rig.script(() => {
      // The row is damaged after the run read the store, so the commit step is the first to meet it.
      rig.raw(db => {
        db.exec('PRAGMA ignore_check_constraints = ON');
        db.prepare("UPDATE item_sources SET session_id = 'damaged' WHERE item_id = ?").run(itemId('broken'));
      });
      return { result: Promise.resolve(ok(notes(ids))), stop: async () => ok(undefined) };
    });

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: 'CURATION_STORE_FOREIGN' });

    expect(countOf(rig, 'items')).toBe(stored);
    expect(countOf(rig, 'ops')).toBe(0);
    expect(callLog(rig)).toEqual([]);
  });

  it.each([
    ['a part of the notes is saved', true],
    ['no note is saved', false],
  ])('writes no second line when the run lost its lock and %s', async (_title, saved) => {
    const { rig, ids } = rigWith([]);
    const path = join(rig.project.root, 'fixture-consent.json');
    const consent = (state: string): void => writeFileSync(path, JSON.stringify({
      v: 1, all: true, bundle: '1.0.0',
      projects: { [join(rig.project.root, NAMES.gitDir)]: { id: 'a'.repeat(32), state, at: '2000-01-01T00:00:00.000Z' } },
    }), { mode: 0o600 });
    consent('on');
    rig.script(answer(() => saved ? [kept(ids), unsent(ids)] : [unsent(ids)]));

    // A new id is made inside the commit, after its guard. The run is not current from then on.
    const outcome = await rig.go({
      env: () => ({ ...startEnv(rig.project), [NAMES.consentFileEnv]: path }),
      itemSuffix: () => {
        consent('off');
        return 'a'.repeat(12);
      },
    });

    expect(outcome.status === 'committed').toBe(saved);
    expect(countOf(rig, 'items')).toBe(saved ? 1 : 0);
    expect(callLog(rig)).toEqual([]);
  });

  it('keeps the commit and logs a code when the second line cannot be written', async () => {
    const { rig, ids } = rigWith([]);
    rig.script(answer(() => {
      mkdirSync(join(rig.project.curationDir, NAMES.curatorCallLog));
      return [kept(ids), unsent(ids)];
    }));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(countOf(rig, 'items')).toBe(1);
    expect(rig.errorCodes()).toHaveLength(1);
  });
});

describe('the weekly maintenance', () => {
  it('retires a candidate that is 60 days old once in seven days and records the time', async () => {
    const rig = createRig();
    rig.seed(1, 2);
    storeWrites(rig, {
      items: [put('stale', 'lesson', 'An old candidate.', { state: 'candidate', activeSinceMs: null, createdAtMs: T0 - 61 * DAY })],
    });

    await rig.go();

    expect(rig.snapshot().items[0]?.state).toBe('retired');
    expect(rows(rig, 'SELECT op, from_state, to_state FROM ops')).toEqual([{ op: 'maintain', from_state: 'candidate', to_state: 'retired' }]);
    expect(rig.snapshot().budgets.maintenanceMs).toBe(T0);

    rig.advance(STAMP_WINDOW);
    await rig.go();

    expect(rig.snapshot().budgets.maintenanceMs).toBe(T0);
    expect(countOf(rig, 'ops')).toBe(1);
  });
});

describe('AC-19 the review run', () => {
  const alpha = (): ItemWrite => put('alpha', 'lesson', 'Alpha line.');
  const sessionOne = sessionId(1);

  it('reviews at the weekly slot with the active index and the sources of each item, and names the ops review-patch', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    storeWrites(rig, { items: [alpha(), put('beta', 'pitfall', 'Beta line.'), put('gamma', 'decision', 'Gamma line.')] });
    rig.script(answer(() => [{ kind: 'patch', itemId: itemId('alpha'), citations: [cite(sessionOne, 1)], fields: { line: 'A better alpha line.' } }]));

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'committed', mode: 'review', deltas: 1 });
    expect(rig.requests).toHaveLength(1);
    expect(rig.requests[0]?.batch.mode).toBe('review');
    for (const title of ['Title alpha', 'Title beta', 'Title gamma']) expect(rig.requests[0]?.batch.stdin).toContain(title);
    expect(rig.requests[0]?.batch.batch.has(`${sessionOne}#1`)).toBe(true);
    expect(rig.tap.calls.resolveCitation).toBe(3);
    expect(rig.snapshot().items.find(item => item.id === itemId('alpha'))?.fields.line).toBe('A better alpha line.');
    expect(rows(rig, 'SELECT op FROM ops ORDER BY id').map(row => row.op)).toEqual(['review-patch']);
    expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: T0, reviewDue: false });
    expect(deliveryCursor(rig) ?? 0).toBe(0);
  });

  it('reviews when the flag is raised although the last review is recent', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    storeWrites(rig, { items: [alpha()], budget: { maintenanceMs: T0 - DAY, lastReviewMs: T0 - DAY, reviewDue: true } });

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'committed', mode: 'review' });
    expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: T0, reviewDue: false });
  });

  it('does not review when a recent review ran and no flag is raised', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    storeWrites(rig, { items: [alpha()], budget: { maintenanceMs: T0 - DAY, lastReviewMs: T0 - DAY } });

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'committed', mode: 'extract' });
  });

  it('runs no review when every active item is pinned', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    storeWrites(rig, { items: [put('fixed', 'lesson', 'A pinned line.', { pinned: true })] });

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'committed', mode: 'extract' });
    expect(rig.tap.calls.resolveCitation).toBe(0);
  });

  it('resolves at most 60 sources and takes the two newest of each item', async () => {
    const cited: string[] = [];
    const rig = createRig({
      archive: { resolveCitation: (p, citation) => { cited.push(citation); return archive.resolveCitation(p, citation); } },
    });
    const ids = rig.seed(3, 3);
    const sources = ids.map(id => ({ sessionId: id, gone: false }));
    const items: ItemWrite[] = (['lesson', 'pitfall', 'decision'] as const).flatMap(type => Array.from({ length: 10 }, (_, index) => ({
      kind: 'put' as const,
      item: ruleItem(`${type}${index}`, type, `A ${type} line.`, { sources }),
      evidence: [cite(ids[0]!, 1), cite(ids[1]!, 2), cite(ids[2]!, 2)],
    })));
    storeWrites(rig, { items });

    const outcome = await rig.go();

    expect(outcome).toMatchObject({ status: 'committed', mode: 'review' });
    expect(cited).toHaveLength(60);
    expect(new Set(cited)).toEqual(new Set([`${ids[1]}#2`, `${ids[2]}#2`]));
  });

  it('parks no range when a review fails three times and starts the interval again', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    storeWrites(rig, { items: [alpha()] });
    rig.script(fail('CURATION_SCHEMA'), fail('CURATION_SCHEMA'), fail('CURATION_SCHEMA'));

    await rig.go();
    rig.advance(2 * HOUR);
    await rig.go();
    rig.advance(7 * HOUR);
    const third = await rig.go();

    expect(third).toMatchObject({ status: 'failed', parked: true });
    expect(rig.requests.map(request => request.batch.mode)).toEqual(['review', 'review', 'review']);
    expect(countOf(rig, 'parked_batches')).toBe(0);
    expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: rig.time.now, reviewDue: false });
  });
});

// ---- the sessions of all agents ----

const texts = (label: string, count: number): string[] => Array.from({ length: count }, (_, at) => `${label} rule ${at + 1}.`);
const onePiece = (seqs: readonly number[]) => seqs.map(seq => [seq, 1, 'later'] as const);

/** A captured session of another agent. Each text is a prompt of one piece, stored as a system row. */
function otherSession(rig: Rig, id: SessionId, prompts: readonly string[], facts: SideFacts = {}): void {
  rig.writer.capture(id, prompts.map(text => ({ text, kind: 'system' as const })));
  rig.writer.side(id, { prompts: onePiece(prompts.map((_, at) => at + 1)), ...facts });
}

const runLater = async (rig: Rig) => {
  rig.advance(STAMP_WINDOW);
  return rig.go();
};
/** A request carries the whole pack, although its type names only what the model child needs. */
const packOf = (rig: Rig, at: number) => rig.requests[at]!.batch as PackedBatch;
const classes = (rig: Rig) => rig.requests.map((_, at) => packOf(rig, at).class);
const sentBy = (rig: Rig, at: number): Set<string> => new Set(sentSessions(rig.requests[at]!));
const citesOf = (rig: Rig, at: number): string[] => packOf(rig, at).citations.map(one => `${one.sessionId}#${one.seq}`);
const readOf = (rig: Rig, id: SessionId) => rig.tap.reads.filter(read => read.sessionId === id);
const many = <T>(from: number, to: number, make: (index: number) => T): T[] =>
  Array.from({ length: to - from + 1 }, (_, at) => make(from + at));
const startedAt = (hour: number, minute: number): string =>
  `2026-12-14T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`;

describe('the first run takes the ten sessions that started last', () => {
  it('passes each other listed session with no read, also one of Claude Code', async () => {
    const rig = createRig();
    for (let n = 1; n <= 12; n += 1) {
      rig.writer.startAt(sessionId(n), startedAt(1, 30 - n));
      rig.writer.capture(sessionId(n), [`Rule ${n}.`]);
    }

    await rig.go();

    expect(sentBy(rig, 0)).toEqual(new Set(many(1, 10, sessionId)));
    expect(positions(rig, [sessionId(11), sessionId(12)])).toEqual([[1, 1, 0], [1, 1, 0]]);
    expect([...readOf(rig, sessionId(11)), ...readOf(rig, sessionId(12))]).toEqual([]);
    expect(deliveryCursor(rig)).toBe(12);
  });

  it('takes the ten of all agents that may give notes, and no other session reaches a pack later', async () => {
    const rig = createRig();
    for (let n = 1; n <= 6; n += 1) {
      rig.writer.startAt(sessionId(n), startedAt(2, n));
      rig.writer.capture(sessionId(n), [`Mine rule ${n}.`]);
    }
    for (let n = 1; n <= 30; n += 1) {
      rig.writer.startAt(agentId(n), startedAt(1, n));
      otherSession(rig, agentId(n), texts(`Other ${n}`, 2), n > 10 ? { notes: 'skip' } : {});
    }

    await rig.go();
    await runLater(rig);
    expect(await runLater(rig)).toMatchObject({ status: 'idle', reason: 'few-events' });

    expect(classes(rig)).toEqual([1, 2]);
    expect(sentBy(rig, 0)).toEqual(new Set(many(1, 6, sessionId)));
    expect(sentBy(rig, 1)).toEqual(new Set(many(7, 10, agentId)));
    expect(positions(rig, many(1, 6, agentId))).toEqual(many(1, 6, () => [2, 2, 0]));
    expect(rig.tap.reads.filter(read => [...many(1, 6, agentId), ...many(11, 30, agentId)].includes(read.sessionId as SessionId)))
      .toEqual([]);
    expect(deliveryCursor(rig)).toBe(16);
  });
});

describe('one trust class in each run', () => {
  it('sends class 1 first, although class 2 has more and was captured first', async () => {
    const rig = createRig();
    otherSession(rig, agentId(1), texts('Other', 8));
    rig.writer.capture(sessionId(1), texts('Mine', 5));

    await rig.go();
    expect(deliveryCursor(rig)).toBe(0);
    await runLater(rig);

    expect(classes(rig)).toEqual([1, 2]);
    expect(sentBy(rig, 0)).toEqual(new Set([sessionId(1)]));
    expect(sentBy(rig, 1)).toEqual(new Set([agentId(1)]));
    expect(deliveryCursor(rig)).toBe(2);
    expect(readOf(rig, sessionId(1)).some(read => read.kinds.includes('system'))).toBe(false);
    expect(readOf(rig, agentId(1)).map(read => read.kinds)).toEqual(
      Array.from({ length: 3 }, () => ['user', 'assistant', 'summary', 'system']),
    );
  });

  it('sends class 2 while class 1 has one message, and that message waits', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), texts('Mine', 1));
    otherSession(rig, agentId(1), texts('Other', 5));

    await rig.go();

    expect(classes(rig)).toEqual([2]);
    expect(sentBy(rig, 0)).toEqual(new Set([agentId(1)]));
    expect(rig.snapshot([sessionId(1)]).sessions).toMatchObject([{ scanSeq: 1, deliverSeq: 0, userEvents: 1, chars: 12 }]);
    expect(await runLater(rig)).toMatchObject({ status: 'idle', reason: 'few-events' });
  });

  it('makes no call when no class has five messages of its own', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), texts('Mine', 4));
    otherSession(rig, agentId(1), texts('Other', 4));
    otherSession(rig, agentId(2), texts('Weak', 4), { agent: 'crush' });

    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'few-events' });

    expect(rig.requests).toHaveLength(0);
    expect(positions(rig, [agentId(1), agentId(2)])).toEqual([[0, 0, 0], [0, 0, 0]]);
  });

  it('refuses the note of a class 3 pack that cites a session of class 1', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), texts('Mine', 1));
    otherSession(rig, agentId(1), texts('Weak', 5), { agent: 'crush' });
    rig.script(answer(() => [addLesson([cite(sessionId(1), 1), cite(agentId(1), 1)])]));

    const outcome = await rig.go();

    expect(classes(rig)).toEqual([3]);
    expect(outcome).toMatchObject({ status: 'failed', reason: 'CURATION_EVIDENCE' });
    expect(rig.snapshot().items).toEqual([]);
  });

  it('keeps the 20 newest sessions of class 3 that wait, and passes the older ones', async () => {
    const rig = createRig();
    await rig.go();
    rig.writer.capture(sessionId(1), texts('Mine', 5));
    for (let n = 1; n <= 25; n += 1) otherSession(rig, agentId(n), texts(`Weak ${n}`, 1), { agent: 'crush' });

    await runLater(rig);

    expect(classes(rig)).toEqual([1]);
    expect(positions(rig, many(1, 5, agentId))).toEqual(many(1, 5, () => [1, 1, 0]));
    expect(positions(rig, many(6, 25, agentId))).toEqual(many(6, 25, () => [0, 0, 0]));
    await runLater(rig);
    expect(sentBy(rig, 1)).toEqual(new Set(many(6, 25, agentId)));
  });
});

describe('old and weak sessions never hide a new one', () => {
  it('leaves 1,100 sessions with skip out of the list', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), texts('Old', 1));
    await rig.go();
    rig.writer.bare(many(1, 1_100, agentId), { notes: 'skip' });
    rig.writer.capture(sessionId(2), texts('New', 4));

    await runLater(rig);

    expect(sentBy(rig, 0)).toEqual(new Set([sessionId(1), sessionId(2)]));
  }, 120_000);

  it('passes a weak session at the start of a full list, so a new session is seen', async () => {
    const rig = createRig();
    await rig.go();
    otherSession(rig, agentId(1), texts('Weak', 1));
    rig.writer.bare(many(2, 1_001, agentId));
    rig.writer.capture(sessionId(1), texts('New', 5));

    expect(await runLater(rig)).toMatchObject({ status: 'idle', reason: 'few-events' });
    expect(positions(rig, [agentId(1)])).toEqual([[1, 1, 0]]);
    expect(deliveryCursor(rig)).toBe(1_000);
    await runLater(rig);

    expect(sentBy(rig, 0)).toEqual(new Set([sessionId(1)]));
  }, 120_000);
});

describe('the prompts of another agent', () => {
  it('does not count or send a prompt that was undone after a run', async () => {
    const rig = createRig();
    otherSession(rig, agentId(1), texts('Other', 4));
    expect(await rig.go()).toMatchObject({ reason: 'few-events' });
    const add = (seq: number): void => {
      rig.writer.capture(agentId(1), [{ text: `Other rule ${seq}.`, kind: 'system' }]);
      rig.writer.side(agentId(1), { prompts: onePiece(many(1, seq, at => at)), undone: [[2, 2]] });
    };

    add(5);
    expect(await runLater(rig)).toMatchObject({ reason: 'few-events' });
    add(6);
    await runLater(rig);

    expect(citesOf(rig, 0)).toEqual([1, 3, 4, 5, 6].map(seq => `${agentId(1)}#${seq}`));
    expect(rig.requests[0]!.batch.stdin).not.toContain('Other rule 2.');
  });

  it('sends a prompt of four pieces one time, also when a page or a run ends inside it', async () => {
    const rig = createRig({ limits: { eventPage: 2 } });
    const pieces = (label: string) => [label, 'in ', 'four ', 'parts.'].map(text => ({ text: `${text}`, kind: 'system' as const }));
    const singles = (label: string) => texts(label, 5).map(text => ({ text, kind: 'system' as const }));
    rig.writer.capture(agentId(1), [
      ...pieces('Alpha '), ...singles('Early').slice(1),
      ...many(1, 30, at => ({ text: `Reply ${at}.`, kind: 'assistant' as const })),
      ...pieces('Bravo '), ...singles('Late'),
    ]);
    rig.writer.side(agentId(1), {
      prompts: [[1, 4, 'later'], ...onePiece([5, 6, 7, 8]), [39, 4, 'later'], ...onePiece([43, 44, 45, 46, 47])],
    });

    await rig.go();
    expect(positions(rig, [agentId(1)])).toEqual([[38, 38, 0]]);
    await runLater(rig);

    const [first, second] = rig.requests.map(request => request.batch.stdin);
    expect(first).toContain('Alpha in four parts.');
    expect(first).not.toContain('Bravo');
    expect(second).toContain('Bravo in four parts.');
    const cites = [...citesOf(rig, 0), ...citesOf(rig, 1)];
    expect(cites).toEqual([1, 5, 6, 7, 8, 38, 39, 43, 44, 45, 46, 47].map(seq => `${agentId(1)}#${seq}`));
  });

  it('leaves a session out of the run that the origins do not name, with no fault', async () => {
    const rig = createRig({
      archive: {
        sessionOrigins: (p, ids) => {
          const found = archive.sessionOrigins(p, ids);
          return found.ok ? ok(new Map([...found.value].filter(([id]) => id !== agentId(1)))) : found;
        },
      },
    });
    otherSession(rig, agentId(1), texts('Gone', 5));
    rig.writer.capture(sessionId(1), texts('Mine', 5));

    await rig.go();

    expect(sentBy(rig, 0)).toEqual(new Set([sessionId(1)]));
    expect(positions(rig, [agentId(1)])).toEqual([]);
    expect(rig.tap.calls.sessionOrigins).toBe(1);
    expect(rig.errorCodes()).not.toContain('NOT_FOUND');
  });

  it('ends the run when the origins can not be read', async () => {
    const rig = createRig({ archive: { sessionOrigins: () => err('IO_ERROR') } });
    rig.writer.capture(sessionId(1), texts('Mine', 5));

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: 'IO_ERROR' });
    expect(rig.requests).toHaveLength(0);
    expect(positions(rig, [sessionId(1)])).toEqual([]);
  });
});

describe('a review of notes with sources of more than one class', () => {
  const sourced = (slug: string, id: SessionId, seq: number): ItemWrite => ({
    kind: 'put', item: ruleItem(slug, 'lesson', `A line of ${slug}.`, { sources: [{ sessionId: id, gone: false }] }),
    evidence: [cite(id, seq)],
  });
  const review = (rig: Rig, items: readonly ItemWrite[]) => {
    storeWrites(rig, { items: [...items], budget: { reviewDue: true } });
    return rig.go();
  };

  it('sends only the sources of the strongest class that is there', async () => {
    const rig = createRig();
    otherSession(rig, agentId(1), texts('Other', 1));
    rig.writer.capture(sessionId(1), texts('Mine', 1));

    // The note of the weak source is first by its name, so only the class can put the other source first.
    await review(rig, [sourced('alpha', agentId(1), 1), sourced('zulu', sessionId(1), 1)]);

    expect(rig.requests[0]!.batch.mode).toBe('review');
    expect(classes(rig)).toEqual([1]);
    expect(citesOf(rig, 0)).toEqual([`${sessionId(1)}#1`]);
    expect(rig.requests[0]!.batch.stdin).not.toContain('Other rule 1.');
    expect([...rig.requests[0]!.batch.sentItemIds]).toHaveLength(2);
  });

  it('sends a prompt source of class 2 whole, and nothing of a source that may not be sent', async () => {
    const rig = createRig();
    rig.writer.capture(agentId(1), ['Keep ', 'every test ', 'small.'].map(text => ({ text, kind: 'system' as const })));
    rig.writer.side(agentId(1), { prompts: [[1, 3, 'later']] });
    otherSession(rig, agentId(2), texts('Skipped', 1), { notes: 'skip' });
    otherSession(rig, agentId(3), texts('Unmarked', 1), { prompts: [[1, 1, 'no']] });

    await review(rig, [sourced('whole', agentId(1), 1), sourced('skipped', agentId(2), 1), sourced('unmarked', agentId(3), 1)]);

    expect(classes(rig)).toEqual([2]);
    expect(citesOf(rig, 0)).toEqual([`${agentId(1)}#1`]);
    expect(rig.requests[0]!.batch.stdin).toContain('"kind":"user"');
    expect(rig.requests[0]!.batch.stdin).toContain('Keep every test small.');
    // One call for the sources of the review, one of the scan that looks for class 1 first, and one before the start of
    // the model, because the pack holds a session of another agent.
    expect(rig.tap.calls.sessionOrigins).toBe(3);
    expect(rig.tap.calls.readEvents).toBe(2);
  });
});

// ---- the reserve of class 1 ----

/** A call in the log of this day that no slot holds. */
function priorTokens(rig: Rig, inputTokens: number, atMs = rig.time.now - HOUR): void {
  good(logCuratorCall(rig.project.project, { at: new Date(atMs).toISOString(), code: 'ok', inputTokens, outputTokens: 0 }, archive));
}

/** Calls of the last 24 hours, one in each hour, that used a slot and no token. */
function otherCalls(rig: Rig, count: number): void {
  for (let n = 1; n <= count; n += 1) {
    const at = rig.time.now - n * HOUR;
    rig.raw(db => db.prepare(`INSERT INTO slots (reserved_ms, token, state) VALUES (?, ?, 'used')`)
      .run(at, `other-call-${n}`.padEnd(24, 'x')));
    priorTokens(rig, 0, at);
  }
}

/** One message of class 1, which is too few for a pack of its own, beside five of class 2. */
function weakBesideMine(rig: Rig): void {
  rig.writer.capture(sessionId(1), texts('Mine', 1));
  otherSession(rig, agentId(1), texts('Other', 5));
}

const heldBack = { status: 'idle', reason: 'reserve' } as const;

/** A pack that did not start leaves no call, no failure, no wait and a free slot. */
function expectNoTrace(rig: Rig): void {
  expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
  expect(countOf(rig, 'parked_batches')).toBe(0);
  expect(rows(rig, `SELECT key FROM config WHERE key = 'curator_daily_wait_ms'`)).toEqual([]);
  expect(rows(rig, `SELECT state FROM slots WHERE token LIKE 'token%'`)).toEqual([{ state: 'freed' }]);
}

/** `count` sessions of class 2 with a later start and a later capture than the sessions before. One has messages. */
function newerOfClassTwo(rig: Rig, count: number): void {
  const others = many(2, count, agentId);
  others.forEach((id, at) => rig.writer.startAt(id, startedAt(2, at)));
  rig.writer.bare(others);
  rig.writer.startAt(agentId(1), startedAt(3, 0));
  otherSession(rig, agentId(1), texts('Other', 5));
}

describe('a pack of class 2 leaves a reserve for class 1', () => {
  it.each([
    ['starts with four other calls in 24 hours', 4, 1],
    ['does not start with five other calls in 24 hours', 5, 0],
  ])('%s', async (_, others, calls) => {
    const rig = createRig();
    weakBesideMine(rig);
    otherCalls(rig, others);

    const outcome = await rig.go();

    expect(rig.requests).toHaveLength(calls);
    expect(outcome).toMatchObject(calls === 1 ? { status: 'committed' } : heldBack);
  });

  it.each([
    ['starts at the last count of tokens that leaves a full pack', 0, 1],
    ['does not start with one token more', 1, 0],
  ])('%s', async (_, over, calls) => {
    const probe = createRig();
    weakBesideMine(probe);
    await probe.go();
    const estimate = estimateCallTokens(probe.requests[0]!.batch.stdin.length, 'structured');
    const rig = createRig();
    weakBesideMine(rig);
    priorTokens(rig, DAILY_TOKEN_LIMIT - FULL - estimate + over);

    const outcome = await rig.go();

    expect(rig.requests).toHaveLength(calls);
    expect(outcome).toMatchObject(calls === 1 ? { status: 'committed' } : heldBack);
  });

  it('leaves no trace of a pack that did not start, and sends class 1 in the next run', async () => {
    const rig = createRig();
    weakBesideMine(rig);
    otherCalls(rig, 5);
    expect(await rig.go()).toMatchObject(heldBack);
    expectNoTrace(rig);
    expect(positions(rig, [agentId(1)])).toEqual([[0, 0, 0]]);

    rig.writer.capture(sessionId(2), texts('More', 5));

    expect(await runLater(rig)).toMatchObject({ status: 'committed' });
    expect(classes(rig)).toEqual([1]);
    expect(sentBy(rig, 0)).toEqual(new Set([sessionId(1), sessionId(2)]));
  });

  it('gives the whole day to class 2 when no session of class 1 is there', async () => {
    const rig = createRig();
    otherSession(rig, agentId(1), texts('Other', 5));
    otherCalls(rig, 9);

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(classes(rig)).toEqual([2]);
    expect(countOf(rig, `slots WHERE state = 'used'`)).toBe(10);
    expect(rig.tap.calls.listRecentSessions).toBe(3);
  });

  it('holds for a session of class 1 that only waits for delivery, with no list read', async () => {
    const rig = createRig();
    await rig.go();
    rig.writer.startAt(sessionId(1), startedAt(1, 0));
    rig.writer.capture(sessionId(1), texts('Mine', 1));
    newerOfClassTwo(rig, 50);
    rig.advance(STAMP_WINDOW);
    otherCalls(rig, 5);

    expect(await rig.go()).toMatchObject(heldBack);
    expect(rig.tap.calls.listRecentSessions).toBe(1);
  });

  it('holds for a session of class 1 that only the newest captures show', async () => {
    const rig = createRig();
    newerOfClassTwo(rig, 50);
    rig.writer.startAt(sessionId(1), startedAt(1, 0));
    rig.writer.capture(sessionId(1), texts('Mine', 5));
    otherCalls(rig, 5);

    expect(await rig.go()).toMatchObject(heldBack);
    expect(positions(rig, [sessionId(1)])).toEqual([[5, 5, 0]]);
  });

  it('holds for a session of class 1 that only the newest starts show', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), texts('Mine', 5));
    expect(await rig.go()).toMatchObject({ status: 'committed' });
    rig.writer.bare(many(1, 50, agentId), { notes: 'skip' });
    otherSession(rig, agentId(60), texts('Other', 5));
    rig.advance(STAMP_WINDOW);
    otherCalls(rig, 4);

    expect(await rig.go()).toMatchObject(heldBack);
    expect(rig.requests).toHaveLength(1);
  });

  it.each([
    ['holds with 49 newer sessions of class 2', 49, heldBack],
    ['ends with 50 newer sessions of class 2', 50, { status: 'committed' }],
  ])('%s', async (_, newer, expected) => {
    const rig = createRig();
    rig.writer.startAt(sessionId(1), startedAt(1, 0));
    rig.writer.capture(sessionId(1), texts('Mine', 5));
    await rig.go();
    newerOfClassTwo(rig, newer);
    rig.advance(STAMP_WINDOW);
    otherCalls(rig, 4);

    expect(await rig.go()).toMatchObject(expected);
  });

  it('ends the run when a list of the reserve can not be read', async () => {
    const rig = createRig({
      archive: { listRecentSessions: (p, opts) => (opts.forNotes === true ? archive.listRecentSessions(p, opts) : err('IO_ERROR')) },
    });
    otherSession(rig, agentId(1), texts('Other', 5));
    otherCalls(rig, 5);

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: 'IO_ERROR' });

    expect(rig.requests).toHaveLength(0);
    expect(failureOf(rig)).toMatchObject({ count: 1, key: null });
  });

  it('does not start when the usage can not be read', async () => {
    const rig = createRig();
    weakBesideMine(rig);
    priorTokens(rig, 0);
    chmodSync(join(rig.project.curationDir, NAMES.curatorCallLog), 0o644);

    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'daily-usage-unavailable' });

    expect(rig.requests).toHaveLength(0);
    expectNoTrace(rig);
  });
});

describe('a refused answer for a pack of class 2', () => {
  it('parks the range at once with no back-off, and the next run sends class 1', async () => {
    const rig = createRig();
    otherSession(rig, agentId(1), texts('Other', 5));
    rig.script(fail('CURATION_SCHEMA'));

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: 'CURATION_SCHEMA', parked: true });

    expect(rows(rig, 'SELECT session_id, from_seq, to_seq, code FROM parked_batches')).toEqual(
      [{ session_id: agentId(1), from_seq: 1, to_seq: 5, code: 'CURATION_SCHEMA' }]);
    expect(positions(rig, [agentId(1)])).toEqual([[5, 5, 0]]);
    expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
    rig.writer.capture(sessionId(1), texts('Mine', 5));
    expect(await runLater(rig)).toMatchObject({ status: 'committed' });
    expect(classes(rig)).toEqual([2, 1]);
  });

  it('keeps the stored failure count of a pack of class 1', async () => {
    const rig = createRig();
    const stored = { failureCount: 2, failureKey: `${sessionId(9)}#1`, backoffUntilMs: T0 - 1 };
    storeWrites(rig, { budget: stored });
    otherSession(rig, agentId(1), texts('Other', 5));
    rig.script(fail('CURATION_REFUSED'));

    expect(await rig.go()).toMatchObject({ status: 'failed', parked: true });

    expect(failureOf(rig)).toEqual({ count: 2, key: stored.failureKey, backoffUntilMs: stored.backoffUntilMs });
  });

  it('backs off and parks nothing for a refused answer of class 1, as before', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), texts('Mine', 5));
    rig.script(fail('CURATION_SCHEMA'));

    expect(await rig.go()).toMatchObject({ status: 'failed', parked: false });

    expect(failureOf(rig)).toEqual({ count: 1, key: `${sessionId(1)}#1`, backoffUntilMs: rig.time.now + HOUR });
    expect(countOf(rig, 'parked_batches')).toBe(0);
  });

  it('backs off for a sign-out, as before', async () => {
    const rig = createRig();
    otherSession(rig, agentId(1), texts('Other', 5));
    rig.script(fail('CURATION_SIGNED_OUT'));

    expect(await rig.go()).toMatchObject({ status: 'failed', parked: false });

    expect(failureOf(rig)).toEqual({ count: 1, key: null, backoffUntilMs: rig.time.now + HOUR });
    expect(positions(rig, [agentId(1)])).toEqual([[0, 0, 0]]);
  });
});

describe('a weak session that cannot be read', () => {
  const BROKEN = agentId(1);
  const GOOD = agentId(2);
  const parked = (rig: Rig) => rows(rig, 'SELECT session_id, from_seq, to_seq, code FROM parked_batches');
  const passedRange = (code: string) => [{ session_id: BROKEN, from_seq: 1, to_seq: 5, code }];
  const noWait = { count: 0, key: null, backoffUntilMs: 0 };

  /** A read of the archive that fails for one session, from the call that `from` names. */
  const failing = (id: SessionId, code: ErrorCode, from = 0): Partial<WorkerArchive> => ({
    readEvents: (p, session, read) => (session === id && (read.afterSeq ?? 0) >= from ? err(code) : archive.readEvents(p, session, read)),
  });

  type Damage = readonly [title: string, code: string, facts: SideFacts, change: (text: string) => string];
  const DAMAGES: readonly Damage[] = [
    ['class 2 with a line that is no JSON', 'IO_ERROR', {}, text => `{\n${text}`],
    ['class 2 with a line past the size limit', 'INPUT_TOO_LARGE', {}, text => `${'x'.repeat(300 * 1024)}\n${text}`],
    ['class 3 with a seq out of turn', 'IO_ERROR', { way: 'add' }, text => text.replace('"seq":1', '"seq":7')],
  ];

  it.each(DAMAGES)('is passed with no wait, and the next one goes out: %s', async (_, code, facts, damage) => {
    const rig = createRig();
    otherSession(rig, BROKEN, texts('Broken', 5), facts);
    otherSession(rig, GOOD, texts('Good', 5), facts);
    rig.writer.rewriteEvents(BROKEN, damage);

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(sentBy(rig, 0)).toEqual(new Set([GOOD]));
    expect(positions(rig, [BROKEN, GOOD])).toEqual([[5, 5, 0], [5, 5, 0]]);
    expect(parked(rig)).toEqual(passedRange(code));
    expect(rig.errorCodes()).toEqual([code]);
    expect(failureOf(rig)).toEqual(noWait);
    rig.writer.capture(sessionId(1), texts('Mine', 5));
    expect(await runLater(rig)).toMatchObject({ status: 'committed' });
    expect(sentBy(rig, 1)).toEqual(new Set([sessionId(1)]));
    expect(deliveryCursor(rig)).toBe(3);
  });

  it('is passed also when no other session is left for the pack', async () => {
    const rig = createRig({ archive: failing(BROKEN, 'NOT_FOUND') });
    otherSession(rig, BROKEN, texts('Broken', 5));

    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'no-events' });

    expect(rig.requests).toHaveLength(0);
    expect(positions(rig, [BROKEN])).toEqual([[5, 5, 0]]);
    expect(parked(rig)).toEqual(passedRange('NOT_FOUND'));
    expect(failureOf(rig)).toEqual(noWait);
    expect(deliveryCursor(rig)).toBe(1);
  });

  it('is passed one time when the call for the other session fails', async () => {
    const rig = createRig({ archive: failing(BROKEN, 'IO_ERROR') });
    otherSession(rig, BROKEN, texts('Broken', 5));
    otherSession(rig, GOOD, texts('Good', 5));
    rig.script(fail('CURATION_SIGNED_OUT'));

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: 'CURATION_SIGNED_OUT' });
    rig.advance(2 * HOUR);
    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(parked(rig)).toEqual(passedRange('IO_ERROR'));
    expect(sentBy(rig, 1)).toEqual(new Set([GOOD]));
  });

  it('gives no event of a read before the one that failed', async () => {
    const rig = createRig({ limits: { eventPage: 2 }, archive: failing(BROKEN, 'IO_ERROR', 2) });
    otherSession(rig, BROKEN, texts('Broken', 5));
    otherSession(rig, GOOD, texts('Good', 5));

    expect(await rig.go()).toMatchObject({ status: 'committed' });

    expect(citesOf(rig, 0).filter(cited => cited.startsWith(BROKEN))).toEqual([]);
    expect(rig.requests[0]!.batch.stdin).not.toContain('Broken rule');
    expect(sentBy(rig, 0)).toEqual(new Set([GOOD]));
    expect(parked(rig)).toEqual(passedRange('IO_ERROR'));
  });

  it.each([
    ['a session of class 1', sessionId(1), 'IO_ERROR', 1],
    ['a busy archive', BROKEN, 'LOCK_BUSY', 0],
  ] as const)('keeps the position and ends the run for %s', async (_, id, code, failures) => {
    const rig = createRig({
      archive: {
        readEvents: (p, session, read) =>
          (session === id && read.kinds?.includes('assistant') === true ? err(code) : archive.readEvents(p, session, read)),
      },
    });
    if (id === BROKEN) otherSession(rig, BROKEN, texts('Broken', 5));
    else rig.writer.capture(sessionId(1), texts('Mine', 5));

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: code });

    expect(positions(rig, [id]).map(([, delivered]) => delivered)).not.toContain(5);
    expect(parked(rig)).toEqual([]);
    expect(failureOf(rig).count).toBe(failures);
  });
});

describe('a review of class 2', () => {
  /** An active note whose only source is a session of another agent. */
  function weakNote(rig: Rig, budget: CommitPlan['budget'] = { reviewDue: true }): void {
    storeWrites(rig, {
      items: [{
        kind: 'put', item: ruleItem('weak', 'lesson', 'A weak line.', { sources: [{ sessionId: agentId(9), gone: false }] }),
        evidence: [cite(agentId(9), 1)],
      }],
      ...(budget === undefined ? {} : { budget }),
    });
  }

  it('gives way to a class 1 pack, also when it fits, and starts in a later run', async () => {
    const rig = createRig();
    otherSession(rig, agentId(9), texts('Note', 1));
    rig.writer.capture(sessionId(1), texts('Mine', 5));
    weakNote(rig);

    expect(await rig.go()).toMatchObject({ status: 'committed', mode: 'extract' });
    expect(rig.snapshot().budgets.reviewDue).toBe(true);
    expect(rig.tap.calls.listSessions).toBe(1);
    expect(await runLater(rig)).toMatchObject({ status: 'committed', mode: 'review' });

    expect(classes(rig)).toEqual([1, 2]);
    expect(rig.snapshot().budgets.reviewDue).toBe(false);
  });

  it('stays due when the day has only the reserve left, with one scan in the run', async () => {
    const rig = createRig();
    otherSession(rig, agentId(9), texts('Note', 5));
    rig.writer.capture(sessionId(1), texts('Mine', 1));
    weakNote(rig);
    otherCalls(rig, 5);

    expect(await rig.go()).toMatchObject(heldBack);

    expect(rig.requests).toHaveLength(0);
    expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: null, reviewDue: true });
    expect(rig.tap.calls.listSessions).toBe(1);
    expectNoTrace(rig);
  });

  it.each([
    ['while the evidence is read', 'resolveCitation', 0],
    ['during the scan', 'listSessions', 0],
    ['while the model works', 'model', 1],
  ] as const)('ends as stale when the user pins a note %s', async (_, step, calls) => {
    let pin = (): void => undefined;
    const rig = createRig({
      archive: {
        resolveCitation: (p, citation) => {
          if (step === 'resolveCitation') pin();
          return archive.resolveCitation(p, citation);
        },
        listSessions: (p, opts) => {
          if (step === 'listSessions') pin();
          return archive.listSessions(p, opts);
        },
      },
    });
    otherSession(rig, agentId(9), texts('Note', 1));
    weakNote(rig);
    pin = () => { good(pinCommand.run(rig.project.project, { itemId: itemId('weak') }, { now: () => rig.time.now })); };
    if (step === 'model') rig.script(answer(() => {
      pin();
      return [];
    }));

    expect(await rig.go()).toMatchObject({ status: 'stale' });

    expect(rig.requests).toHaveLength(calls);
    expect(rig.snapshot().items).toMatchObject([{ pinned: true }]);
    expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: null, reviewDue: true });
  });

  it('stays due when the scan can not read', async () => {
    const rig = createRig({ archive: { listSessions: () => err('IO_ERROR') } });
    otherSession(rig, agentId(9), texts('Note', 1));
    weakNote(rig);

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: 'IO_ERROR' });

    expect(rig.requests).toHaveLength(0);
    expect(rig.snapshot().budgets.reviewDue).toBe(true);
  });

  it('stays due and makes no call when a list of the reserve can not be read', async () => {
    const rig = createRig({ archive: { listRecentSessions: () => err('IO_ERROR') } });
    otherSession(rig, agentId(9), texts('Note', 1));
    weakNote(rig);
    otherCalls(rig, 5);

    expect(await rig.go()).toMatchObject({ status: 'failed', reason: 'IO_ERROR' });

    expect(rig.requests).toHaveLength(0);
    expect(rig.snapshot().budgets.reviewDue).toBe(true);
  });

  it('ends the try at once when its answer is refused, with no back-off', async () => {
    const rig = createRig();
    otherSession(rig, agentId(9), texts('Note', 1));
    weakNote(rig);
    rig.script(fail('CURATION_SCHEMA'));

    expect(await rig.go()).toMatchObject({ status: 'failed', parked: true });

    expect(rig.requests.map(request => request.batch.mode)).toEqual(['review']);
    expect(classes(rig)).toEqual([2]);
    expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
    expect(countOf(rig, 'parked_batches')).toBe(0);
    expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: rig.time.now, reviewDue: false });
  });

  it('keeps a review of class 1 as before, also with nine other calls', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), texts('Mine', 1));
    storeWrites(rig, { items: [put('mine', 'lesson', 'A line.')], budget: { reviewDue: true } });
    otherCalls(rig, 9);

    expect(await rig.go()).toMatchObject({ status: 'committed', mode: 'review' });
    expect(rig.tap.calls.listRecentSessions).toBe(0);
  });
});

describe('class 1 goes out in the same run with and without sessions of class 2', () => {
  /**
   * The runs are 31 minutes apart, from midnight UTC, and go on for some runs after the last session of class 1. A
   * pack that is late or lost after that shows as a difference too, so the rest of the day adds nothing.
   */
  const RUNS_AFTER = 5;
  const MIDNIGHT = Math.ceil(T0 / DAY) * DAY;

  interface Script {
    /** The runs before which a new session of class 1 arrives. */
    readonly mine: readonly number[];
    readonly messages?: number;
    /** The run before which a note of class 1 is due for review. */
    readonly review?: number;
    /** Each rig takes its own options, so a fault of one day does not reach the other. */
    readonly options?: () => Parameters<typeof createRig>[0];
  }

  /** The second read of each session of class 1 fails one time. */
  function cutByAFailedRead(): Parameters<typeof createRig>[0] {
    const failed = new Set<string>();
    return {
      limits: { eventPage: 6 },
      archive: {
        readEvents: (p, id, opts) => {
          if (id[14] !== '4' || opts.afterSeq === 0 || (opts.kinds?.length ?? 0) < 2 || failed.has(id)) {
            return archive.readEvents(p, id, opts);
          }
          failed.add(id);
          return err('IO_ERROR');
        },
      },
    };
  }

  /** The runs that sent class 1, with the mode and the citations. With `weak`, a session of class 2 arrives before each run. */
  async function day({ mine, messages = 5, review, options }: Script, weak: boolean) {
    const rig = createRig({ ...options?.(), recordUsage: false });
    rig.time.now = MIDNIGHT;
    const sent: Array<{ run: number; mode: string; cites: string[] }> = [];
    let run = 0;
    let weakCalls = 0;
    let mineTokens = 0;
    const model: Behaviour = request => {
      const batch = request.batch as PackedBatch;
      const tokens = estimateCallTokens(batch.stdin.length, 'text');
      priorTokens(rig, tokens, rig.time.now);
      if (batch.class === 1) {
        mineTokens += tokens;
        sent.push({ run, mode: batch.mode, cites: batch.citations.map(one => `${one.sessionId}#${one.seq}`) });
        return answer(() => [])(request);
      }
      // No answer adds a note, so no review that notes of class 2 raise is in a script. That one is accepted.
      weakCalls += 1;
      return (weakCalls % 3 === 0 ? fail('CURATION_SCHEMA') : answer(() => []))(request);
    };
    const runs = Math.max(...mine, review ?? 0) + RUNS_AFTER;
    rig.script(...many(1, 2 * runs, () => model));
    // The writer keeps every record in one month, so the start times are those of one day in it.
    const arrives = (id: SessionId): void =>
      rig.writer.startAt(id, new Date(Date.UTC(2026, 11, 14) + run * STAMP_WINDOW).toISOString().replace('.000Z', 'Z'));
    for (run = 0; run < runs; run += 1) {
      if (mine.includes(run)) {
        arrives(sessionId(run + 1));
        rig.writer.capture(sessionId(run + 1), texts(`Mine ${run}`, messages));
      }
      if (weak) {
        arrives(agentId(run + 1));
        otherSession(rig, agentId(run + 1), texts(`Other ${run}`, 5));
      }
      if (run === review) storeWrites(rig, { items: [put('mine', 'lesson', 'A line.')], budget: { reviewDue: true } });
      await rig.go();
      rig.advance(STAMP_WINDOW);
    }
    return { sent, mineTokens, weakCalls, parked: countOf(rig, 'parked_batches') };
  }

  it.each<[string, Script]>([
    ['five messages every nine runs', { mine: [0, 9, 18, 27, 36] }],
    ['a review of notes of class 1', { mine: [0, 9, 18], review: 14 }],
    ['packs that the read budget cuts', { mine: [0, 9, 18], messages: 8, options: () => ({ limits: { eventPage: 1 } }) }],
    ['packs that a failed read cuts', { mine: [0, 9, 18], messages: 8, options: cutByAFailedRead }],
    ['Claude Code in the morning and in the evening, another agent all day', { mine: [0, 30] }],
  ])('%s', async (_, script) => {
    const without = await day(script, false);
    const with_ = await day(script, true);

    // The script stays inside the reserve: five calls and the tokens of one full pack.
    expect(without.sent.length).toBeLessThanOrEqual(5);
    expect(without.mineTokens).toBeLessThanOrEqual(FULL);
    expect(without.sent.length).toBeGreaterThanOrEqual(script.mine.length);
    expect(with_.weakCalls).toBeGreaterThanOrEqual(3);
    expect(with_.parked).toBeGreaterThan(0);
    expect(with_.sent).toEqual(without.sent);
  }, 120_000);

  it('a note of class 2 that is due for review', async () => {
    const rig = createRig();
    otherSession(rig, agentId(1), texts('Other', 3));
    otherSession(rig, agentId(2), texts('Second', 2));
    rig.script(answer(() => [addLesson([cite(agentId(1), 1), cite(agentId(2), 1)])]));
    await rig.go();
    expect(rig.snapshot().items.map(item => item.state)).toEqual(['active']);
    rig.advance(7 * DAY);
    rig.writer.capture(sessionId(1), texts('Mine', 5));

    await rig.go();

    expect(rig.requests.map(request => [request.batch.mode, (request.batch as PackedBatch).class]).at(-1)).toEqual(['extract', 1]);
  });
});

describe('a project with only Claude Code', () => {
  it('makes the same calls of the archive port in each run as before the reserve, and reads the runner records', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    const calls = (): Record<string, number> => Object.fromEntries(Object.entries(rig.tap.calls).filter(([, n]) => n > 0));
    const runs: Array<Record<string, number>> = [];
    const oneRun = async (): Promise<void> => {
      const before = calls();
      rig.advance(STAMP_WINDOW);
      await rig.go();
      runs.push(Object.fromEntries(Object.entries(calls()).map(([key, n]) => [key, n - (before[key] ?? 0)])));
    };

    await oneRun();
    await oneRun();
    storeWrites(rig, { items: [put('mine', 'lesson', 'A line.')], budget: { reviewDue: true } });
    await oneRun();

    expect(rig.requests.map(request => request.batch.mode)).toEqual(['extract', 'review']);
    const every = { checkActiveProject: 1, checkClaudeDir: 1, listDeletions: 1, sessionOrigins: 1 };
    expect(runs).toEqual([
      // A run reads the two records before the model step, and a run with a call reads them again for it.
      { ...every, guardPath: 14, listRecentSessions: 1, listSessions: 1, readEvents: 4, readAnchorSibling: 4 },
      { ...every, guardPath: 9, listRecentSessions: 0, listSessions: 1, readEvents: 0, readAnchorSibling: 2 },
      {
        ...every, guardPath: 15, listRecentSessions: 0, listSessions: 0, readEvents: 0, resolveCitation: 1,
        scanSecrets: 2, readAnchorSibling: 4,
      },
    ]);
  });
});

// ---- what can support or change a note ----

/** A stored note with one source link at seq 1 for each session. */
function noteOf(slug: string, state: 'candidate' | 'active', ids: readonly SessionId[]): ItemWrite {
  return {
    kind: 'put',
    item: ruleItem(slug, 'lesson', `A line of ${slug}.`, {
      state, activeSinceMs: state === 'active' ? T0 : null, sources: ids.map(id => ({ sessionId: id, gone: false })),
    }),
    evidence: ids.map(id => cite(id, 1)),
  };
}

const stateOf = (rig: Rig, slug: string): string | undefined =>
  rig.snapshot().items.find(item => item.id === itemId(slug))?.state;
const reinforceOf = (slug: string, ...ids: readonly SessionId[]): CuratorDelta =>
  ({ kind: 'reinforce', itemId: itemId(slug), citations: ids.map(id => cite(id, 1)) });
const retireOf = (slug: string, ...ids: readonly SessionId[]): CuratorDelta =>
  ({ kind: 'retire', itemId: itemId(slug), reason: 'Use another option.', citations: ids.map(id => cite(id, 1)) });
const SAME_NATIVE: SideFacts = { native_id: 'native-same' };

describe('what can support or change a note', () => {
  it('keeps the note of two added sessions a candidate, also with typed set', async () => {
    const rig = createRig();
    const added: SideFacts = { way: 'add', prompts: many(1, 3, seq => [seq, 1, 'claimed'] as const) };
    otherSession(rig, agentId(1), texts('One', 3), added);
    otherSession(rig, agentId(2), texts('Two', 3), added);
    rig.script(answer(() => [addLesson([cite(agentId(1), 1), cite(agentId(2), 1)])]));

    await rig.go();

    expect(classes(rig)).toEqual([3]);
    expect(rig.snapshot().items.map(item => item.state)).toEqual(['candidate']);
  });

  it.each([
    ['becomes active over two runs', {}, 'active'],
    ['stays a candidate over two runs when the two sessions are copies', SAME_NATIVE, 'candidate'],
  ] as const)('a note of class 2 %s', async (_, facts, state) => {
    const rig = createRig();
    otherSession(rig, agentId(1), texts('One', 5), facts);
    rig.script(answer(() => [addLesson([cite(agentId(1), 1)], 'Shared')]));
    await rig.go();
    const [first] = rig.snapshot().items;
    expect(first?.state).toBe('candidate');

    rig.writer.capture(agentId(1), [{ text: 'One rule again.', kind: 'system' }]);
    rig.writer.side(agentId(1), { ...facts, prompts: onePiece(many(1, 6, at => at)) });
    otherSession(rig, agentId(2), texts('Two', 4), facts);
    rig.script(answer(() => [
      { kind: 'reinforce', itemId: first!.id, citations: [cite(agentId(1), 6), cite(agentId(2), 1)] },
    ]));
    await runLater(rig);

    expect(rig.requests).toHaveLength(2);
    expect(rig.snapshot().items.map(item => item.state)).toEqual([state]);
  });

  it.each([
    ['of a session that is there', agentId(1), () => undefined, 'active'],
    ['of another agent whose session was deleted', agentId(1), (rig: Rig) => { rig.writer.remove(agentId(1), 'forget'); }, 'candidate'],
    ['of another agent whose side file is lost', agentId(1), (rig: Rig) => { rig.writer.loseSide(agentId(1)); }, 'candidate'],
    ['of Claude Code whose session was deleted', sessionId(1), (rig: Rig) => { rig.writer.remove(sessionId(1), 'forget'); }, 'candidate'],
  ] as const)('counts a stored source %s only when it can be read', async (_, source, lose, state) => {
    const rig = createRig();
    await rig.go();
    if (source === agentId(1)) otherSession(rig, source, texts('Old', 1));
    else rig.writer.capture(source, ['An old rule.']);
    await runLater(rig);
    storeWrites(rig, { items: [noteOf('kept', 'candidate', [source])] });
    rig.writer.capture(sessionId(2), texts('New', 5));
    rig.script(answer(() => {
      lose(rig);
      return [reinforceOf('kept', sessionId(2))];
    }));

    await runLater(rig);

    expect(classes(rig)).toEqual([1]);
    expect(stateOf(rig, 'kept')).toBe(state);
  });

  it('gives the second change of one reply the source that the first one added', async () => {
    const rig = createRig();
    storeWrites(rig, { items: [noteOf('kept', 'candidate', [sessionId(9)])] });
    rig.writer.capture(sessionId(1), texts('Newer', 3).map(text => ({ text, at: '2026-12-16T00:00:00Z' })));
    rig.writer.capture(sessionId(2), texts('Older', 3).map(text => ({ text, at: '2026-12-13T00:00:00Z' })));
    rig.script(answer(() => [
      reinforceOf('kept', sessionId(1)),
      { kind: 'patch', itemId: itemId('kept'), fields: { title: 'An older title' }, citations: [cite(sessionId(2), 1)] },
    ]));

    await rig.go();

    expect(rig.snapshot().items).toMatchObject([{ state: 'candidate', fields: { title: 'Title kept' } }]);
    expect(rows(rig, 'SELECT DISTINCT session_id AS id FROM item_sources ORDER BY session_id'))
      .toEqual([{ id: sessionId(1) }, { id: sessionId(9) }]);
  });

  it.each([
    ['newer than the message', '2026-12-16T00:00:00Z', 'retired'],
    ['older than the message', '2026-12-13T00:00:00Z', 'active'],
  ])('reads the time of a stored message: evidence %s', async (_, at, state) => {
    const rig = createRig();
    await rig.go();
    rig.writer.capture(sessionId(1), ['A newer rule.']);
    await runLater(rig);
    storeWrites(rig, { items: [noteOf('kept', 'active', [sessionId(1)])] });
    rig.writer.capture(sessionId(2), texts('New', 5).map(text => ({ text, at })));
    rig.script(answer(() => [retireOf('kept', sessionId(2))]));

    await runLater(rig);

    expect(stateOf(rig, 'kept')).toBe(state);
  });

  it.each([
    ['a line that is no JSON', (text: string) => `{\n${text}`, 'IO_ERROR'],
    ['a seq out of turn', (text: string) => text.replace('"seq":1', '"seq":7'), 'IO_ERROR'],
    ['a line past the size limit', (text: string) => `${'x'.repeat(300 * 1024)}\n${text}`, 'INPUT_TOO_LARGE'],
  ] as const)('commits without failure when the events of a stored source have %s', async (_, damage, code) => {
    const refused: ErrorCode[] = [];
    const rig = createRig({
      archive: {
        readEvents: (p, id, read) => {
          const page = archive.readEvents(p, id, read);
          if (!page.ok) refused.push(page.error.code);
          return page;
        },
      },
    });
    await rig.go();
    // The scan of this run passes the whole session, so no later scan reads it.
    rig.writer.capture(sessionId(1), texts('Old', 5));
    rig.script(answer(() => []));
    await runLater(rig);
    storeWrites(rig, { items: [noteOf('kept', 'active', [sessionId(1)])] });
    rig.writer.rewriteEvents(sessionId(1), damage);
    rig.writer.capture(sessionId(2), texts('New', 5));
    rig.script(answer(() => [retireOf('kept', sessionId(2))]));

    const outcome = await runLater(rig);

    expect(refused).toEqual([code]);
    expect(outcome).toMatchObject({ status: 'committed' });
    expect(failureOf(rig).count).toBe(0);
    expect(stateOf(rig, 'kept')).toBe('retired');
  });

  it('shows a later change of one reply the sessions that a signal of use cites', async () => {
    const rig = createRig();
    // The first run of a project is a review, so the run under test comes after it.
    await rig.go();
    storeWrites(rig, { items: [noteOf('kept', 'active', [sessionId(9)])] });
    rig.writer.capture(sessionId(1), texts('Newer', 3).map(text => ({ text, at: '2026-12-16T00:00:00Z' })));
    rig.writer.capture(sessionId(2), texts('Older', 3).map(text => ({ text, at: '2026-12-13T00:00:00Z' })));
    rig.script(answer(() => [
      { kind: 'applied', itemId: itemId('kept'), citations: [cite(sessionId(1), 1)] },
      retireOf('kept', sessionId(2)),
    ]));

    await runLater(rig);

    expect(rig.requests).toHaveLength(1);
    expect(stateOf(rig, 'kept')).toBe('active');
  });

  it('changes a note that is in the review pack, and not one with a live source outside it', async () => {
    const rig = createRig();
    rig.writer.capture(sessionId(1), texts('Mine', 1));
    otherSession(rig, agentId(1), texts('Other', 1));
    storeWrites(rig, {
      items: [noteOf('seen', 'active', [sessionId(1)]), noteOf('unseen', 'active', [agentId(1)])], budget: { reviewDue: true },
    });
    rig.script(answer(() => [retireOf('seen', sessionId(1)), retireOf('unseen', sessionId(1))]));

    await rig.go();

    expect(rig.requests.map(request => request.batch.mode)).toEqual(['review']);
    expect(citesOf(rig, 0)).toEqual([`${sessionId(1)}#1`]);
    expect([stateOf(rig, 'seen'), stateOf(rig, 'unseen')]).toEqual(['retired', 'active']);
  });

  it('reads no copy group in a project with only Claude Code', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    rig.script(answer(request => [addLesson(userCitations(request, 6))]));
    await rig.go();
    const [note] = rig.snapshot().items;
    storeWrites(rig, { budget: { reviewDue: true } });
    rig.script(answer(() =>
      [{ kind: 'retire', itemId: note!.id, reason: 'Use another option.', citations: [cite(sessionId(1), 3)] }]));

    await runLater(rig);

    expect(rig.snapshot().items.map(item => item.state)).toEqual(['retired']);
    expect(rig.tap.calls.copyGroups).toBe(0);
  });

  describe('a read of the facts that fails', () => {
    type Door = 'sessionOrigins' | 'copyGroups' | 'readEvents';
    const rigThatFails = (door: Door, code: ErrorCode) => {
      const fault = { on: false };
      const rig = createRig({
        archive: {
          sessionOrigins: (p, ids) => (fault.on && door === 'sessionOrigins' ? err(code) : archive.sessionOrigins(p, ids)),
          copyGroups: async (p, ids) => (fault.on && door === 'copyGroups' ? err(code) : archive.copyGroups(p, ids)),
          readEvents: (p, id, read) => (fault.on && door === 'readEvents' ? err(code) : archive.readEvents(p, id, read)),
        },
      });
      return { rig, fault };
    };
    /** A run whose reply retires a stored note, with the archive failing from the reply on. */
    async function retireRun(door: Door, code: ErrorCode) {
      const { rig, fault } = rigThatFails(door, code);
      storeWrites(rig, { items: [noteOf('kept', 'candidate', [sessionId(1)])] });
      rig.writer.capture(sessionId(1), texts('Old', 1));
      otherSession(rig, agentId(1), texts('Other', 5));
      const reply = () => [retireOf('kept', agentId(1))];
      rig.script(answer(() => {
        fault.on = true;
        return reply();
      }), answer(reply));
      return { rig, fault, outcome: await rig.go() };
    }

    it.each<Door>(['sessionOrigins', 'copyGroups', 'readEvents'])(
      'records no failure when %s is busy, and the next run sends the pack again', async door => {
        const { rig, fault, outcome } = await retireRun(door, 'LOCK_BUSY');

        expect(outcome).toMatchObject({ status: 'failed', reason: 'LOCK_BUSY' });
        expect(failureOf(rig)).toEqual({ count: 0, key: null, backoffUntilMs: 0 });
        fault.on = false;
        expect(await runLater(rig)).toMatchObject({ status: 'committed' });
        expect(citesOf(rig, 1)).toEqual(citesOf(rig, 0));
      },
    );

    // An I/O error of one row read says that the session is damaged, so the event door takes another code.
    it.each<[Door, ErrorCode]>([['sessionOrigins', 'IO_ERROR'], ['copyGroups', 'IO_ERROR'], ['readEvents', 'UNTRUSTED_FILE']])(
      'backs off when %s fails in another way, and writes nothing', async (door, code) => {
        const { rig, outcome } = await retireRun(door, code);

        expect(outcome).toMatchObject({ status: 'failed', reason: code });
        expect(failureOf(rig).count).toBe(1);
        expect(rows(rig, 'SELECT count(DISTINCT session_id) AS n FROM item_sources')).toEqual([{ n: 1 }]);
      },
    );

    it('makes no read for a reply with only signals of use', async () => {
      const { rig, fault } = rigThatFails('sessionOrigins', 'LOCK_BUSY');
      await rig.go();
      storeWrites(rig, { items: [noteOf('kept', 'active', [sessionId(1)])] });
      rig.writer.capture(sessionId(2), texts('New', 5));
      rig.script(answer(() => {
        fault.on = true;
        return [{ kind: 'applied', itemId: itemId('kept'), citations: [cite(sessionId(2), 1)] }];
      }));

      expect(await runLater(rig)).toMatchObject({ status: 'committed', deltas: 1 });
    });
  });

  it('makes no call of the archive while a write transaction is open', async () => {
    const seen: Array<{ door: string; open: boolean }> = [];
    let watch: Rig | undefined;
    /** True when another connection cannot start a write. */
    const open = (): boolean => watch!.raw(db => {
      try {
        db.exec('BEGIN IMMEDIATE');
        db.exec('ROLLBACK');
        return false;
      } catch {
        return true;
      }
    });
    const note = (door: string): void => { if (watch !== undefined) seen.push({ door, open: open() }); };
    const rig = createRig({
      archive: {
        sessionOrigins: (p, ids) => { note('sessionOrigins'); return archive.sessionOrigins(p, ids); },
        copyGroups: async (p, ids) => { note('copyGroups'); return archive.copyGroups(p, ids); },
        readEvents: (p, id, read) => { note('readEvents'); return archive.readEvents(p, id, read); },
      },
    });
    storeWrites(rig, {
      items: [noteOf('kept', 'candidate', [sessionId(1)]), noteOf('twice', 'active', [agentId(2), agentId(3)])],
      signals: [agentId(2), agentId(3)].map(id =>
        ({ itemId: itemId('twice'), sessionId: id, kind: 'contradicted', citation: `${id}#1`, note: '' })),
    });
    rig.writer.capture(sessionId(1), texts('Old', 1));
    otherSession(rig, agentId(1), texts('Other', 5));
    otherSession(rig, agentId(2), texts('Second', 1));
    otherSession(rig, agentId(3), texts('Third', 1));
    rig.script(answer(() => [reinforceOf('kept', agentId(1))]));
    watch = rig;
    expect(rig.raw(db => {
      db.exec('BEGIN IMMEDIATE');
      const held = open();
      db.exec('ROLLBACK');
      return held;
    })).toBe(true);

    // The first run does the maintenance, and the second one commits a reply.
    await rig.go();
    await runLater(rig);

    expect(classes(rig)).toEqual([2]);
    expect(new Set(seen.map(call => call.door))).toEqual(new Set(['sessionOrigins', 'copyGroups', 'readEvents']));
    expect(seen.filter(call => call.open)).toEqual([]);
  });

  it.each([
    ['of two sources', {}, 'retired'],
    ['of copies', SAME_NATIVE, 'active'],
  ] as const)('retires a note in the maintenance at two contradictions %s only', async (_, facts, state) => {
    const rig = createRig();
    otherSession(rig, agentId(1), texts('One', 1), facts);
    otherSession(rig, agentId(2), texts('Two', 1), facts);
    storeWrites(rig, {
      items: [noteOf('twice', 'active', [agentId(1), agentId(2)])],
      signals: [agentId(1), agentId(2)].map(id =>
        ({ itemId: itemId('twice'), sessionId: id, kind: 'contradicted', citation: `${id}#1`, note: '' })),
    });

    await rig.go();

    expect(rig.tap.calls.copyGroups).toBe(1);
    expect(stateOf(rig, 'twice')).toBe(state);
  });
});

describe('a signed-out answer is free', () => {
  const usedSlot = (rig: Rig, atMs: number): void => {
    rig.raw(db => db.prepare(`INSERT INTO slots (reserved_ms, token, state) VALUES (?, ?, 'used')`).run(atMs, 'lost'.padEnd(24, 'x')));
  };
  const usageOf = (rig: Rig) => {
    const report = doctor(rig.project.project, {
      archive, stages: noStages, git, now: () => rig.time.now, busyMs: 500, env: () => ({}), version: () => ok('2.1.358'),
    });
    if (!report.ok) throw new Error(report.error.code);
    return { curator: report.value.curator, usage: report.value.dailyUsage };
  };
  const slotStates = (rig: Rig): readonly unknown[] => rows(rig, 'SELECT state FROM slots ORDER BY reserved_ms').map(row => row.state);
  /** A run whose real model child prints what the fake `claude` does in `config`. */
  async function signedOut(rig: Rig, config: Readonly<Record<string, unknown>>, keepSlot = false): Promise<void> {
    const model = installFakeModel(rig, config);
    // A run that ends between the log line and the freed slot leaves the slot used.
    const curator = (request: CuratorRequest) => model.curator(keepSlot ? { ...request, refund: () => {} } : request);
    expect(await rig.go({ curator })).toMatchObject({ status: 'failed', reason: 'CURATION_SIGNED_OUT', parked: false });
  }
  const seeded = (): Rig => {
    const rig = createRig();
    rig.seed(2, 3);
    return rig;
  };

  it('costs no call and no token with no token count, and frees the slot of the run', async () => {
    const rig = seeded();

    await signedOut(rig, { mode: 'sign-out' });

    expect(slotStates(rig)).toEqual(['freed']);
    expect(usageOf(rig)).toMatchObject({ curator: 'CURATION_SIGNED_OUT', usage: { calls: 0, tokens: 0 } });
    expect(failureOf(rig)).toEqual({ count: 1, key: null, backoffUntilMs: T0 + HOUR });
    expect(countOf(rig, 'parked_batches')).toBe(0);
  });

  /** What Claude Code 2 printed when it was signed out: a count of zero for the input and for the output. */
  const NOTHING_USED = { mode: 'sign-out-envelope', usage: { input_tokens: 0, output_tokens: 0 } };

  it('uses no call in ten runs that give both counts as zero', async () => {
    const rig = seeded();
    // Early on a day, so that the ten runs are all of that day.
    rig.time.now = Math.ceil(T0 / DAY) * DAY + HOUR;
    const model = installFakeModel(rig, NOTHING_USED);

    for (let run = 1; run <= 10; run += 1) {
      expect(await rig.go({ curator: model.curator })).toMatchObject({ status: 'failed', reason: 'CURATION_SIGNED_OUT' });
      // The back-off of a signed-out program is over, so that the next run can make its call.
      storeWrites(rig, { budget: { failureCount: 0, failureKey: null, backoffUntilMs: 0 } });
      rig.advance(STAMP_WINDOW);
    }

    expect(slotStates(rig)).toEqual(Array.from({ length: 10 }, () => 'freed'));
    expect(usageOf(rig).usage).toMatchObject({ calls: 0, tokens: 0 });
  });

  it.each([
    ['both token counts', { input_tokens: 40, output_tokens: 2 }, 42],
    ['an input count of zero and an output count', { input_tokens: 0, output_tokens: 2 }, 2],
    ['one token count', { output_tokens: 2 }, FULL],
    ['one token count of zero', { output_tokens: 0 }, FULL],
  ])('keeps the used slot and counts the call with %s', async (_title, usage, tokens) => {
    const rig = seeded();

    await signedOut(rig, { mode: 'sign-out-envelope', usage });

    expect(slotStates(rig)).toEqual(['used']);
    expect(usageOf(rig).usage).toMatchObject({ calls: 1, tokens });
  });

  it('costs no pack when the slot was not freed, and the line stays the line of that slot', async () => {
    const rig = seeded();

    await signedOut(rig, { mode: 'sign-out' }, true);

    expect(slotStates(rig)).toEqual(['used']);
    expect(usageOf(rig).usage).toMatchObject({ calls: 0, tokens: 0 });
  });

  it('takes no slot of another call: a used slot with no line still costs a pack', async () => {
    const rig = seeded();

    await signedOut(rig, { mode: 'sign-out' });
    // A call of one minute before whose line was lost. It goes in after the run, which it would else not let start.
    usedSlot(rig, T0 - MINUTE);

    expect(slotStates(rig)).toEqual(['used', 'freed']);
    expect(usageOf(rig).usage).toMatchObject({ calls: 1, tokens: FULL });
  });
});

it('doctor reports a format 1 store without an upgrade, and the worker upgrades it without a model call', async () => {
  const rig = createRig({ format1: true });
  const before = readFileSync(rig.dbPath);
  const report = good(doctor(rig.project.project, {
    archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock,
    env: () => startEnv(rig.project), version: () => ok('2.1.300'),
  }));
  expect(report.store).toEqual({ state: 'open', check: 'ok', upgradeNote: 'The store waits for the format 2 upgrade.' });
  expect(readFileSync(rig.dbPath).equals(before)).toBe(true);

  expect(await rig.go()).toMatchObject({ status: 'idle' });
  expect(rig.raw(db => db.prepare('PRAGMA user_version').get())).toEqual({ user_version: 2 });
  expect(rig.requests).toHaveLength(0);
});
