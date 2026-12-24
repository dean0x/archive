import { rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { err, ok } from '@internal/contract';
import type { FeedbackInput, ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { BARRIER_CHILD_KILL_MS, makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import { fixtureBatch } from '../../../tests/helpers/capture-batch.js';
import { runGit } from '../../../tests/helpers/git.js';
import { spawnReadyChild } from '../../../tests/helpers/spawn.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { inProcessRunner, uuid } from '../../../tests/helpers/transcript.js';
import { queue, runWorkerOk, sourceFolderFor, testSourceRoot, turn, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { acceptedSourceFolders } from '../src/capture/backfill.js';
import { locateSession } from '../src/capture/session-source.js';
import { createProject } from '../src/install/data-folder.js';
import { installLockPath } from '../src/install/install-lock.js';
import { preflightInit } from '../src/install/preflight.js';
import { withFileLock, withMaintLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { parseSession } from '../src/parser/session.js';
import type { RedactionRunner } from '../src/redact/runner.js';
import { findHeader } from '../src/store/headers.js';
import { readState } from '../src/store/state.js';
import { appendFeedback } from '../src/store/feedback.js';
import { writeBatch } from '../src/store/writer.js';
import { readEvents } from '../src/api.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(() => rmSync(p.root, { recursive: true }));

const sid = (n: number): SessionId => uuid(6_000 + n) as SessionId;
const turns = (id: SessionId) => storedEvents(p, id).length;

it('shares the locks across two linked worktrees and loses no event when both write', async () => {
  const root = emptyRoot(true);
  const left = join(homedir(), 'project-left');
  const right = join(homedir(), 'project-right');
  const barrier = makeBarrier();
  try {
    runGit(root, ['commit', '--allow-empty', '-m', 'fixture']);
    for (const dir of [left, right]) runGit(root, ['worktree', 'add', '--detach', dir]);
    unwrap(createProject(unwrap(preflightInit(left, { probe: () => ok(undefined) }))));
    const a = unwrap(checkActiveProject(left));
    const b = unwrap(checkActiveProject(right));
    expect(b.storeDir).toBe(a.storeDir);
    const installA = unwrap(installLockPath(left));
    const installB = unwrap(installLockPath(right));
    expect(withFileLock(installA, 0, () => withFileLock(installB, 0, () => ok('entered')))).toEqual(err('LOCK_BUSY'));
    expect(withMaintLock(a, () => withMaintLock(b, () => ok('entered')))).toEqual(err('LOCK_BUSY'));

    const batch = join(barrier, 'batch.json');
    writeFileSync(batch, JSON.stringify(fixtureBatch(sid(1), 0, 2)));
    const point = 'generation-raised';
    const script = fileURLToPath(new URL('../../../tests/helpers/interleave-child.ts', import.meta.url));
    const child = spawnReadyChild(process.execPath, [script, 'write', point, barrier, batch], '', left, BARRIER_CHILD_KILL_MS);
    const next = fixtureBatch(sid(2), 0, 2);
    try {
      await waitForReach(barrier, point);
      expect(writeBatch(b, next, { waitMs: 0 })).toEqual(err('LOCK_BUSY'));
    } finally {
      release(barrier, point);
      await child.exit;
    }
    expect(await child.exit).toBe(0);
    unwrap(writeBatch(b, next));
    expect([sid(1), sid(2)].map(id => unwrap(readEvents(b, id, { limit: 100 })).lastSeq)).toEqual([2, 2]);
    expect(unwrap(readState(a)).published).toBe(2);
  } finally {
    for (const dir of [left, right, root, barrier]) rmSync(dir, { recursive: true, force: true });
  }
}, 35_000);

describe('two writers that parsed the same offsets', () => {
  it('stores the events once: the second batch is refused and nothing is written', async () => {
    writeSession(p.root, sid(1), turn(p.root, 1));
    queue(p, 'Stop', sid(2));
    await runWorkerOk(p);
    const root = testSourceRoot();
    const located = unwrap(locateSession(p, root, unwrap(acceptedSourceFolders(p, root)), sid(1)));
    const parse = async () => unwrap(await parseSession({
      p, sessionId: sid(1), sources: [located.main], head: null, endedAt: null, runner: inProcessRunner,
    }));
    const first = await parse();
    const second = await parse();
    expect(first.batch?.events).toHaveLength(2);
    unwrap(writeBatch(p, first.batch ?? ({} as never)));
    const refused = writeBatch(p, second.batch ?? ({} as never));
    expect(refused.ok ? 'ok' : refused.error.code).toBe('CONCURRENT_CHANGE');
    expect(turns(sid(1))).toBe(2);
    expect(unwrap(readEvents(p, sid(1), { limit: 100 })).events.map(event => event.seq)).toEqual([1, 2]);
  });

  it('is detected in the worker: it parses again and finds nothing new', async () => {
    const id = sid(1);
    writeSession(p.root, id, turn(p.root, 1));
    queue(p, 'Stop', id);
    // While the worker redacts its first event, another writer captures the same lines and publishes them.
    let rival = false;
    const runner: RedactionRunner = {
      close: () => undefined,
      redact: async (text, cap) => {
        if (!rival) {
          rival = true;
          const root = testSourceRoot();
          const located = unwrap(locateSession(p, root, unwrap(acceptedSourceFolders(p, root)), id));
          const parsed = unwrap(await parseSession({
            p, sessionId: id, sources: [located.main], head: null, endedAt: null, runner: inProcessRunner,
          }));
          unwrap(writeBatch(p, parsed.batch ?? ({} as never)));
        }
        return inProcessRunner.redact(text, cap);
      },
    };
    const report = await runWorkerOk(p, { runner });
    expect(rival).toBe(true);
    expect(report.done).toBe(1);
    expect(turns(id)).toBe(2);
    expect(unwrap(readState(p)).published).toBe(1);
  });
});

describe('a Stop and a SessionEnd for one session', () => {
  it('stores each event once, in one run and over two runs, and ends the session', async () => {
    writeSession(p.root, sid(1), turn(p.root, 1));
    queue(p, 'Stop', sid(1));
    queue(p, 'SessionEnd', sid(1));
    await runWorkerOk(p);
    queue(p, 'Stop', sid(1));
    await runWorkerOk(p);
    queue(p, 'SessionEnd', sid(1));
    await runWorkerOk(p);
    expect(turns(sid(1))).toBe(2);
    expect(unwrap(findHeader(p, sid(1)))).toMatchObject({ status: 'ended', event_count: 2 });
  });
});

describe('capture beside appendFeedback', () => {
  it('leaves the lock free between the batches of a multi-batch backfill', async () => {
    const folder = sourceFolderFor(p.root);
    [1, 2, 3].forEach(n => writeSession(p.root, sid(n), turn(p.root, n), folder));
    queue(p, 'SessionStart', sid(1));
    const feedback: FeedbackInput = { kind: 'item_loaded', item_id: 'item-1', session_id: null, citation: null, note: 'n' };
    const waits: boolean[] = [];
    // The runner is called between the lock holds of two batches. A feedback call there must get the lock at once.
    const runner: RedactionRunner = {
      close: () => undefined,
      redact: async (text, cap) => {
        waits.push((await appendFeedback(p, feedback)).ok);
        return inProcessRunner.redact(text, cap);
      },
    };
    await runWorkerOk(p, { runner, backfillLimits: { files: 1, bytes: 10_000_000 }, waitMs: 2_000 });
    expect(waits.length).toBeGreaterThanOrEqual(3);
    expect(waits.every(Boolean)).toBe(true);
    expect([1, 2, 3].map(n => turns(sid(n)))).toEqual([2, 2, 2]);
  });
});
