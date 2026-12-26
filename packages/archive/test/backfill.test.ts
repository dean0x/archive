import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { appendFixtureTombstone } from '../../../tests/helpers/record-fixture.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { jsonl, uuid } from '../../../tests/helpers/transcript.js';
import {
  linkSession, queue, runWorkerOk, sourceFolderFor, testSourceRoot, turn, writeSession,
} from '../../../tests/helpers/worker-fixture.js';
import { acceptedSourceFolders, runBackfill } from '../src/capture/backfill.js';
import type { BackfillContext, Candidate, CaptureVerdict } from '../src/capture/backfill.js';
import { encodeFolderName } from '../src/capture/source-root.js';
import { checkActiveProject } from '../src/project.js';
import { readState } from '../src/store/state.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(() => rmSync(p.root, { recursive: true }));

const sid = (n: number): SessionId => uuid(2_000 + n) as SessionId;
const age = (path: string, secondsAgo: number): void => {
  const at = new Date(Date.now() - secondsAgo * 1_000);
  utimesSync(path, at, at);
};

describe('acceptedSourceFolders', () => {
  it('holds the folder of the root, its prefix siblings and the folder of each worktree, in that order', () => {
    const root = testSourceRoot();
    const own = encodeFolderName(p.root);
    const worktree = join(dirname(p.root), 'linked-tree');
    const names = [own, `${own}-packages-app`, `${own}-lossy`, 'unrelated', encodeFolderName(worktree)];
    for (const name of names) mkdirSync(join(root, name), { recursive: true });
    const folders = unwrap(acceptedSourceFolders(p, root, { worktrees: () => ok([p.root, worktree]) }));
    expect(folders[0]).toBe(own);
    expect(folders[1]).toBe(encodeFolderName(worktree));
    expect(new Set(folders)).toEqual(new Set([own, encodeFolderName(worktree), `${own}-packages-app`, `${own}-lossy`]));
  });

  it('does not ask git for worktrees in a project that is not a git project', () => {
    const plain = unwrap(checkActiveProject(initializedRoot(false)));
    let asked = 0;
    const folders = unwrap(acceptedSourceFolders(plain, testSourceRoot(), { worktrees: () => { asked += 1; return ok([]); } }));
    expect(asked).toBe(0);
    expect(folders).toEqual([encodeFolderName(plain.root)]);
    rmSync(plain.root, { recursive: true });
  });

  it('fails when the worktree list fails, and the caller decides', () => {
    const result = acceptedSourceFolders(p, testSourceRoot(), { worktrees: () => err('IO_ERROR') });
    expect(result.ok ? 'ok' : result.error.code).toBe('IO_ERROR');
  });
});

function context(folders: readonly string[], captured: string[], over: Partial<BackfillContext> = {}): BackfillContext {
  return {
    p, root: testSourceRoot(), folders, tombstoned: new Set(),
    capture: (candidate: Candidate): Promise<Result<CaptureVerdict>> => {
      captured.push(candidate.sessionId);
      return Promise.resolve(ok('captured'));
    },
    ...over,
  };
}

describe('runBackfill', () => {
  it('completes a managed pass without opening any source folder', async () => {
    writeSession(p.root, SESSION, turn(p.root, 1));
    const scan = context([], [], { managed: true });
    const result = await runBackfill({ ...scan, get folders(): readonly string[] { throw new Error('Source access'); } }, {});
    expect(result).toMatchObject({ ok: true, value: { complete: true, counts: { captured: 0 } } });
  });

  it('takes the oldest file first', async () => {
    const folder = sourceFolderFor(p.root);
    const files = [1, 2, 3].map(n => writeSession(p.root, sid(n), turn(p.root, n), folder));
    age(files[0] ?? '', 10);
    age(files[1] ?? '', 300);
    age(files[2] ?? '', 100);
    const order: string[] = [];
    const step = unwrap(await runBackfill(context([encodeFolderName(p.root)], order), {}));
    expect(order).toEqual([sid(2), sid(3), sid(1)]);
    expect(step).toMatchObject({ complete: true, counts: { captured: 3, skipped: 0, tombstoned: 0 } });
  });

  it('stops at the file bound, keeps progress, and a second run goes on from there', async () => {
    const folder = sourceFolderFor(p.root);
    [1, 2, 3, 4, 5].forEach(n => age(writeSession(p.root, sid(n), turn(p.root, n), folder), 1_000 - n * 100));
    const name = encodeFolderName(p.root);
    const first: string[] = [];
    const one = unwrap(await runBackfill(context([name], first), {}, { files: 2, bytes: 1_000_000 }));
    expect(first).toEqual([sid(1), sid(2)]);
    expect(one.complete).toBe(false);
    expect(one.progress[name]).toMatchObject({ complete: false, after: { session_id: sid(2) } });
    const second: string[] = [];
    const two = unwrap(await runBackfill(context([name], second), one.progress, { files: 2, bytes: 1_000_000 }));
    expect(second).toEqual([sid(3), sid(4)]);
    const third: string[] = [];
    const three = unwrap(await runBackfill(context([name], third), two.progress, { files: 2, bytes: 1_000_000 }));
    expect(third).toEqual([sid(5)]);
    expect(three.complete).toBe(true);
    expect(three.progress[name]?.complete).toBe(true);
  });

  it('stops at the byte bound but always takes the first file of a run', async () => {
    const folder = sourceFolderFor(p.root);
    [1, 2, 3].forEach(n => age(writeSession(p.root, sid(n), turn(p.root, n), folder), 1_000 - n * 100));
    const taken: string[] = [];
    const step = unwrap(await runBackfill(context([encodeFolderName(p.root)], taken), {}, { files: 10, bytes: 1 }));
    expect(taken).toEqual([sid(1)]);
    expect(step.complete).toBe(false);
  });

  it('does not read a folder again once its progress says complete', async () => {
    const name = encodeFolderName(p.root);
    writeSession(p.root, sid(1), turn(p.root, 1));
    const taken: string[] = [];
    const step = unwrap(await runBackfill(context([name], taken), { [name]: { after: null, complete: true } }));
    expect(taken).toEqual([]);
    expect(step.complete).toBe(true);
  });

  it('skips a tombstoned id and counts it', async () => {
    const folder = sourceFolderFor(p.root);
    writeSession(p.root, sid(1), turn(p.root, 1), folder);
    writeSession(p.root, sid(2), turn(p.root, 2), folder);
    const taken: string[] = [];
    const step = unwrap(await runBackfill(
      context([encodeFolderName(p.root)], taken, { tombstoned: new Set([sid(1)]) }), {},
    ));
    expect(taken).toEqual([sid(2)]);
    expect(step.counts).toMatchObject({ captured: 1, tombstoned: 1 });
  });

  it('takes only regular files whose first entry cwd resolves to this project, and counts the rest', async () => {
    const own = encodeFolderName(p.root);
    const folder = sourceFolderFor(p.root);
    // A sibling folder with a lossy name holds a session of another project.
    const other = unwrap(checkActiveProject(initializedRoot(true)));
    const lossy = join(testSourceRoot(), `${own}-lossy`);
    mkdirSync(lossy, { recursive: true });
    writeSession(p.root, sid(1), turn(p.root, 1), folder);
    writeSession(other.root, sid(2), turn(other.root, 2), lossy);
    // A link with a session name, a folder with a session name, a file with no cwd, and a name that is no session.
    const target = join(dirname(p.root), 'link-target.jsonl');
    writeFileSync(target, jsonl(turn(p.root, 3)));
    linkSession(folder, sid(3), target);
    mkdirSync(join(folder, `${sid(4)}${NAMES.jsonlSuffix}`));
    writeSession(p.root, sid(5), ['{"type":"user"}'], folder);
    writeFileSync(join(folder, 'notes.jsonl'), jsonl(turn(p.root, 6)));
    const taken: string[] = [];
    const step = unwrap(await runBackfill(context([own, `${own}-lossy`], taken), {}));
    expect(taken).toEqual([sid(1)]);
    // The link, the folder, the foreign project and the file with no cwd.
    expect(step.counts).toMatchObject({ captured: 1, skipped: 4 });
    expect(step.complete).toBe(true);
    rmSync(other.root, { recursive: true });
    rmSync(target);
  });

  it('counts a skipped session and goes on when the capture says skipped', async () => {
    const folder = sourceFolderFor(p.root);
    writeSession(p.root, sid(1), turn(p.root, 1), folder);
    writeSession(p.root, sid(2), turn(p.root, 2), folder);
    const taken: string[] = [];
    const step = unwrap(await runBackfill(context([encodeFolderName(p.root)], taken, {
      capture: candidate => { taken.push(candidate.sessionId); return Promise.resolve(ok('skipped')); },
    }), {}));
    expect(taken).toHaveLength(2);
    expect(step.counts).toMatchObject({ captured: 0, skipped: 2 });
  });

  it('stops at a failure of the store and does not move the progress past the failed file', async () => {
    const folder = sourceFolderFor(p.root);
    [1, 2].forEach(n => age(writeSession(p.root, sid(n), turn(p.root, n), folder), 1_000 - n * 100));
    const name = encodeFolderName(p.root);
    const taken: string[] = [];
    const result = await runBackfill(context([name], taken, {
      capture: candidate => {
        taken.push(candidate.sessionId);
        return Promise.resolve(candidate.sessionId === sid(2) ? err('LOCK_BUSY') : ok('captured'));
      },
    }), {});
    expect(result.ok ? 'ok' : result.error.code).toBe('LOCK_BUSY');
    expect(taken).toEqual([sid(1), sid(2)]);
  });

  it('treats a folder that is absent as done and a link folder as skipped', async () => {
    const own = encodeFolderName(p.root);
    const target = join(dirname(p.root), 'folder-target');
    mkdirSync(target);
    symlinkSync(target, join(testSourceRoot(), `${own}-link`));
    const step = unwrap(await runBackfill(context([own, `${own}-link`], []), {}));
    expect(step.complete).toBe(true);
    expect(step.counts.skipped).toBe(1);
    rmSync(target, { recursive: true });
  });

  it('refuses a bound that is not a positive whole number', async () => {
    const result = await runBackfill(context([], []), {}, { files: 0, bytes: 10 });
    expect(result.ok ? 'ok' : result.error.code).toBe('BAD_INPUT');
  });
});

describe('the first SessionStart after init', () => {
  it('backfills the earlier sessions of the project with no user action', async () => {
    const folder = sourceFolderFor(p.root);
    writeSession(p.root, sid(1), turn(p.root, 1), folder);
    writeSession(p.root, sid(2), turn(p.root, 2), folder);
    writeSession(p.root, SESSION, turn(p.root, 3), folder);
    queue(p, 'SessionStart', SESSION);
    await runWorkerOk(p);
    expect(storedEvents(p, sid(1))).toHaveLength(2);
    expect(storedEvents(p, sid(2))).toHaveLength(2);
    expect(storedEvents(p, SESSION)).toHaveLength(2);
    expect(unwrap(readState(p)).backfill[encodeFolderName(p.root)]).toMatchObject({ complete: true });
  });

  it('backfills the earlier sessions when the transcript of the first SessionStart is not there yet', async () => {
    const folder = sourceFolderFor(p.root);
    writeSession(p.root, sid(1), turn(p.root, 1), folder);
    writeSession(p.root, sid(2), turn(p.root, 2), folder);
    queue(p, 'SessionStart', SESSION);
    const report = await runWorkerOk(p);
    expect(report).toMatchObject({ done: 0, invalid: 0 });
    expect(storedEvents(p, sid(1))).toHaveLength(2);
    expect(storedEvents(p, sid(2))).toHaveLength(2);
    expect(unwrap(readState(p)).backfill[encodeFolderName(p.root)]).toMatchObject({ complete: true });
  });

  it('backfills the earlier sessions when the session of the first SessionStart was forgotten', async () => {
    const folder = sourceFolderFor(p.root);
    writeSession(p.root, sid(1), turn(p.root, 1), folder);
    writeSession(p.root, SESSION, turn(p.root, 3), folder);
    unwrap(appendFixtureTombstone(p, { n: 1, session_id: SESSION, deleted_at: '2026-12-14T00:00:00Z', reason: 'forget' }));
    queue(p, 'SessionStart', SESSION);
    const report = await runWorkerOk(p);
    expect(report).toMatchObject({ done: 0, tombstoned: 1 });
    expect(storedEvents(p, sid(1))).toHaveLength(2);
    expect(() => storedEvents(p, SESSION)).toThrow();
    expect(unwrap(readState(p)).backfill[encodeFolderName(p.root)]).toMatchObject({ complete: true });
  });

  it('goes on over several runs when the files exceed the run bound, and skips a forgotten session', async () => {
    const folder = sourceFolderFor(p.root);
    [1, 2, 3, 4].forEach(n => age(writeSession(p.root, sid(n), turn(p.root, n), folder), 1_000 - n * 100));
    unwrap(appendFixtureTombstone(p, { n: 1, session_id: sid(3), deleted_at: '2026-12-14T00:00:00Z', reason: 'forget' }));
    writeSession(p.root, OTHER_SESSION, turn(p.root, 9), folder);
    queue(p, 'SessionStart', OTHER_SESSION);
    // One round per worker run, two files per run: the progress in state.json carries the scan.
    await runWorkerOk(p, { backfillLimits: { files: 2, bytes: 10_000_000 }, maxRounds: 1 });
    expect(unwrap(readState(p)).backfill[encodeFolderName(p.root)]?.complete).toBe(false);
    queue(p, 'SessionStart', OTHER_SESSION);
    await runWorkerOk(p, { backfillLimits: { files: 2, bytes: 10_000_000 }, maxRounds: 1 });
    queue(p, 'SessionStart', OTHER_SESSION);
    await runWorkerOk(p, { backfillLimits: { files: 2, bytes: 10_000_000 }, maxRounds: 1 });
    expect(unwrap(readState(p)).backfill[encodeFolderName(p.root)]?.complete).toBe(true);
    for (const n of [1, 2, 4]) expect(storedEvents(p, sid(n)), `session ${n}`).toHaveLength(2);
    expect(() => storedEvents(p, sid(3))).toThrow();
  });
});
