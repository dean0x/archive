import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { appendFixtureTombstone } from '../../../tests/helpers/record-fixture.js';
import { runGit } from '../../../tests/helpers/git.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { inProcessRunner, uuid } from '../../../tests/helpers/transcript.js';
import {
  queue, queueNames, runWorkerOk, sourceFolderFor, turn, writeSession,
} from '../../../tests/helpers/worker-fixture.js';
import { raiseOverflow } from '../src/capture/queue.js';
import { encodeFolderName } from '../src/capture/source-root.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { readState } from '../src/store/state.js';
import type { RedactionRunner } from '../src/redact/runner.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(() => rmSync(p.root, { recursive: true }));

const sid = (n: number): SessionId => uuid(5_000 + n) as SessionId;
const queueDir = () => join(p.root, archivePath(NAMES.queueDir));
const turns = (id: SessionId) => storedEvents(p, id).length;
const state = () => unwrap(readState(p));

function session(n: number, cwd = p.root, folder?: string): SessionId {
  writeSession(cwd, sid(n), turn(cwd, n), folder);
  return sid(n);
}

describe('a temp item and an old temp item', () => {
  const temp = (name: string, ageMs: number): string => {
    const path = join(queueDir(), `${NAMES.queueTempPrefix}${name}`);
    writeFileSync(path, '', { mode: 0o600 });
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
    return path;
  };

  it('never reads a temp item, and removes only a temp item older than one hour', async () => {
    queue(p, 'Stop', session(1));
    const fresh = temp('fresh', 1_000);
    const old = temp('old', 2 * 3_600_000);
    // A temp item that holds a complete item is still not an item: the worker lists only names without a dot.
    writeFileSync(fresh, `${JSON.stringify({
      v: 1, event: 'Stop', session_id: session(2), agent_id: null, checkout: 'p', at: '2026-12-14T00:00:00Z',
    })}\n`);
    await runWorkerOk(p);
    expect(turns(sid(1))).toBe(2);
    expect(() => storedEvents(p, sid(2))).toThrow();
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });
});

describe('a forgotten session', () => {
  it('gives the outcome tombstoned, removes the item and writes nothing', async () => {
    const id = session(1);
    unwrap(appendFixtureTombstone(p, { n: 1, session_id: id, deleted_at: '2026-12-14T00:00:00Z', reason: 'forget' }));
    queue(p, 'Stop', id);
    const report = await runWorkerOk(p);
    expect(report).toMatchObject({ tombstoned: 1, done: 0, invalid: 0 });
    expect(queueNames(p)).toEqual([]);
    expect(findHeader(p, id).ok).toBe(false);
    expect(existsSync(join(p.root, archivePath(NAMES.sessionsDir)))).toBe(false);
  });
});

describe('a kill after publication and before the removal of the item', () => {
  it('leaves the item queued, and the retry stores no event twice and removes it', async () => {
    const id = session(1);
    queue(p, 'Stop', id);
    // The writer stops at the pause point after step 6, as a kill would: events and header are durable.
    const killed = await runWorkerOk(p, { pause: point => { if (point === 'published') throw new Error('killed'); } });
    expect(killed.done).toBe(0);
    expect(queueNames(p)).toHaveLength(1);
    expect(turns(id)).toBe(2);
    const retry = await runWorkerOk(p);
    expect(retry.done).toBe(1);
    expect(turns(id)).toBe(2);
    expect(queueNames(p)).toEqual([]);
  });
});

describe('the overflow pass', () => {
  it('captures a known session, a new session and the queued ones when the queue was full, then removes the flag', async () => {
    const known = session(1);
    queue(p, 'Stop', known);
    await runWorkerOk(p);
    // The source of the known session grows. Its hook found a full queue, as did the one of a new session.
    writeSession(p.root, known, [...turn(p.root, 1), ...turn(p.root, 11)]);
    const queued = [session(2), session(3)];
    for (const id of queued) expect(queue(p, 'Stop', id, { bound: 2 })).toBe('queued');
    const fresh = session(4);
    expect(queue(p, 'Stop', fresh, { bound: 2 })).toBe('overflow');
    expect(queueNames(p)).toContain(NAMES.queueOverflow);
    await runWorkerOk(p, { queueBound: 2 });
    expect([known, ...queued, fresh].map(turns)).toEqual([4, 2, 2, 2]);
    expect(queueNames(p)).toEqual([]);
    expect(state().overflow).toBeNull();
  });

  it('runs the whole backfill scan page by page and loses no session beyond the first page', async () => {
    const ids = [1, 2, 3, 4, 5].map(n => {
      const id = session(n);
      const at = new Date(Date.now() - (10 - n) * 60_000);
      utimesSync(join(sourceFolderFor(p.root), `${id}.jsonl`), at, at);
      return id;
    });
    queue(p, 'Stop', ids[0] as SessionId);
    await runWorkerOk(p);
    unwrap(raiseOverflow(p));
    const report = await runWorkerOk(p, { backfillLimits: { files: 2, bytes: 10_000_000 } });
    expect(report.rounds).toBeGreaterThan(1);
    expect(ids.map(turns)).toEqual([2, 2, 2, 2, 2]);
    expect(queueNames(p)).toEqual([]);
  });

  it('keeps a new flag that appears during the pass, and runs a second pass for it', async () => {
    const first = session(1);
    queue(p, 'Stop', first);
    await runWorkerOk(p);
    unwrap(raiseOverflow(p));
    const late = sid(9);
    let raised = false;
    // The first capture of the pass raises a new flag and writes a new session that the scan has not listed.
    const runner: RedactionRunner = {
      close: () => undefined,
      redact: (text, cap) => {
        if (!raised) {
          raised = true;
          unwrap(raiseOverflow(p));
          writeSession(p.root, late, turn(p.root, 9));
        }
        return inProcessRunner.redact(text, cap);
      },
    };
    session(2);
    const report = await runWorkerOk(p, { runner });
    expect(raised).toBe(true);
    expect(turns(late)).toBe(2);
    expect(turns(sid(2))).toBe(2);
    expect(report.rounds).toBeGreaterThanOrEqual(2);
    expect(queueNames(p)).toEqual([]);
  });

  it('captures the only item of a linked worktree at an unrelated path that a full queue dropped, also across restarts', async () => {
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    const worktree = join(dirname(p.root), 'elsewhere');
    runGit(p.root, ['worktree', 'add', '-b', 'side', worktree]);
    const linked = session(1, worktree);
    const others = [2, 3, 4].map(n => session(n));
    queue(p, 'Stop', others[0] as SessionId);
    await runWorkerOk(p);
    unwrap(raiseOverflow(p));
    // One file per page and one round per run: the pass needs several runs, and the progress is on disk between them.
    let runs = 0;
    for (; runs < 12 && queueNames(p).length > 0; runs += 1) {
      await runWorkerOk(p, { backfillLimits: { files: 1, bytes: 10_000_000 }, maxRounds: 1 });
      if (runs === 0) expect(state().overflow).not.toBeNull();
    }
    expect(queueNames(p)).toEqual([]);
    expect(runs).toBeGreaterThan(2);
    expect(turns(linked)).toBe(2);
    expect(others.map(turns)).toEqual([2, 2, 2]);
    expect(encodeFolderName(worktree)).not.toBe(encodeFolderName(p.root));
    mkdirSync(worktree, { recursive: true });
    rmSync(worktree, { recursive: true });
  });
});
