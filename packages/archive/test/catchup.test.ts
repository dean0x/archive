import { readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { storedEvents, storedOffsets } from '../../../tests/helpers/session-capture.js';
import { appendSourceFile, jsonl, uuid } from '../../../tests/helpers/transcript.js';
import {
  queue, runWorkerOk, sourceFolderFor, testSourceRoot, turn, writeSession, writeSubagent,
} from '../../../tests/helpers/worker-fixture.js';
import { acceptedSourceFolders } from '../src/capture/backfill.js';
import { knownSessions, runCatchUp } from '../src/capture/catchup.js';
import type { CatchUpContext } from '../src/capture/catchup.js';
import { encodeFolderName } from '../src/capture/source-root.js';
import { checkActiveProject } from '../src/project.js';
import { readState } from '../src/store/state.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(() => rmSync(p.root, { recursive: true }));

const sid = (n: number): SessionId => uuid(3_000 + n) as SessionId;

function catchUpContext(captured: SessionId[]): CatchUpContext {
  const root = testSourceRoot();
  return {
    p, root, folders: unwrap(acceptedSourceFolders(p, root)),
    key: Buffer.from(unwrap(readState(p)).hmac_key, 'hex'),
    capture: id => { captured.push(id); return Promise.resolve(ok('captured')); },
  };
}

async function captureNow(id: SessionId): Promise<void> {
  queue(p, 'Stop', id);
  await runWorkerOk(p);
}

describe('runCatchUp', () => {
  it('leaves a session alone when its source is what the stored offsets describe', async () => {
    writeSession(p.root, sid(1), turn(p.root, 1));
    await captureNow(sid(1));
    const captured: SessionId[] = [];
    const step = unwrap(await runCatchUp(catchUpContext(captured), null));
    expect(captured).toEqual([]);
    expect(step).toMatchObject({ examined: 1, captured: 0, complete: true, after: sid(1) });
  });

  it('leaves the cursor before a managed session that stopped on an error', async () => {
    const path = writeSession(p.root, sid(1), turn(p.root, 1));
    await captureNow(sid(1));
    appendSourceFile(path, jsonl(turn(p.root, 2)));
    const captured: SessionId[] = [];
    const context = { ...catchUpContext(captured), managed: true };
    const stopped = await runCatchUp({ ...context, capture: async () => err('NOT_ACTIVE') }, null);
    expect(stopped).toEqual(err('NOT_ACTIVE'));
    unwrap(await runCatchUp(context, null));
    expect(captured).toEqual([sid(1)]);
  });

  it('finds bytes that were added after the last capture by the size', async () => {
    const path = writeSession(p.root, sid(1), turn(p.root, 1));
    await captureNow(sid(1));
    appendSourceFile(path, jsonl(turn(p.root, 2)));
    const captured: SessionId[] = [];
    unwrap(await runCatchUp(catchUpContext(captured), null));
    expect(captured).toEqual([sid(1)]);
  });

  it('finds a source that has the same size and mtime but other bytes, by the fingerprints', async () => {
    const path = writeSession(p.root, sid(1), turn(p.root, 1, 'question A', 'answer A'));
    // A whole second is exact in a float, so the time can be put back as it was.
    const second = 1_800_000_000;
    utimesSync(path, second, second);
    await captureNow(sid(1));
    const before = statSync(path);
    writeFileSync(path, readFileSync(path, 'utf8').replace('question A', 'question B'));
    utimesSync(path, second, second);
    expect(statSync(path).size).toBe(before.size);
    expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
    const captured: SessionId[] = [];
    unwrap(await runCatchUp(catchUpContext(captured), null));
    expect(captured).toEqual([sid(1)]);
  });

  it('finds a subagent file that the offsets do not name yet', async () => {
    writeSession(p.root, sid(1), turn(p.root, 1));
    await captureNow(sid(1));
    writeSubagent(sourceFolderFor(p.root), sid(1), 'agent-new.jsonl', turn(p.root, 2));
    const captured: SessionId[] = [];
    unwrap(await runCatchUp(catchUpContext(captured), null));
    expect(captured).toEqual([sid(1)]);
  });

  it('leaves a session alone when no accepted folder holds its source', async () => {
    const path = writeSession(p.root, sid(1), turn(p.root, 1));
    await captureNow(sid(1));
    unlinkSync(path);
    const captured: SessionId[] = [];
    const step = unwrap(await runCatchUp(catchUpContext(captured), null));
    expect(captured).toEqual([]);
    expect(step.examined).toBe(1);
  });

  it('goes through the known sessions in id order, at most `limit` per run, and continues from the cursor', async () => {
    for (const n of [3, 1, 2]) writeSession(p.root, sid(n), turn(p.root, n));
    for (const n of [3, 1, 2]) await captureNow(sid(n));
    for (const n of [1, 2, 3]) appendSourceFile(join(sourceFolderFor(p.root), `${sid(n)}.jsonl`), jsonl(turn(p.root, n + 10)));
    const captured: SessionId[] = [];
    const first = unwrap(await runCatchUp(catchUpContext(captured), null, 2));
    expect(captured).toEqual([sid(1), sid(2)]);
    expect(first).toMatchObject({ after: sid(2), complete: false });
    const second = unwrap(await runCatchUp(catchUpContext(captured), first.after, 2));
    expect(captured).toEqual([sid(1), sid(2), sid(3)]);
    expect(second.complete).toBe(true);
  });

  it('lists the known sessions by their headers, in id order', async () => {
    for (const n of [2, 1]) writeSession(p.root, sid(n), turn(p.root, n));
    for (const n of [2, 1]) await captureNow(sid(n));
    expect(unwrap(knownSessions(p)).map(session => session.id)).toEqual([sid(1), sid(2)]);
  });

  it('refuses a limit that is not a positive whole number', async () => {
    writeSession(p.root, sid(1), turn(p.root, 1));
    await captureNow(sid(1));
    const result = await runCatchUp(catchUpContext([]), null, 0);
    expect(result.ok ? 'ok' : result.error.code).toBe('BAD_INPUT');
  });
});

describe('the catch-up at SessionStart', () => {
  it('captures bytes that a crashed session wrote after its last capture, with no item of its own', async () => {
    const path = writeSession(p.root, sid(1), turn(p.root, 1));
    await captureNow(sid(1));
    appendSourceFile(path, jsonl(turn(p.root, 2)));
    expect(storedEvents(p, sid(1))).toHaveLength(2);
    queue(p, 'SessionStart', SESSION);
    writeSession(p.root, SESSION, turn(p.root, 9));
    await runWorkerOk(p);
    expect(storedEvents(p, sid(1))).toHaveLength(4);
  });

  it('compares the known sources when the transcript of the SessionStart item is not there yet', async () => {
    const path = writeSession(p.root, sid(1), turn(p.root, 1));
    await captureNow(sid(1));
    appendSourceFile(path, jsonl(turn(p.root, 2)));
    queue(p, 'SessionStart', SESSION);
    await runWorkerOk(p);
    expect(storedEvents(p, sid(1))).toHaveLength(4);
  });

  it('goes on from its cursor in the next rounds until it has compared every known session', async () => {
    for (const n of [1, 2]) writeSession(p.root, sid(n), turn(p.root, n));
    writeSession(p.root, SESSION, turn(p.root, 9));
    // The first SessionStart captures all three sessions and takes the backfill to its end.
    queue(p, 'SessionStart', SESSION);
    await runWorkerOk(p);
    for (const n of [1, 2]) appendSourceFile(join(sourceFolderFor(p.root), `${sid(n)}.jsonl`), jsonl(turn(p.root, n + 10)));
    queue(p, 'SessionStart', SESSION);
    await runWorkerOk(p, { catchUpSessions: 1 });
    for (const n of [1, 2]) expect(storedEvents(p, sid(n))).toHaveLength(4);
  });

  it('drops the offsets of a subagent file that is gone', async () => {
    const folder = sourceFolderFor(p.root);
    writeSession(p.root, sid(1), turn(p.root, 1));
    const sub = writeSubagent(folder, sid(1), 'agent-old.jsonl', turn(p.root, 2));
    await captureNow(sid(1));
    expect(storedOffsets(p, sid(1))?.files['agent-old.jsonl']).toBeDefined();
    unlinkSync(sub);
    queue(p, 'SessionStart', SESSION);
    writeSession(p.root, SESSION, turn(p.root, 9));
    await runWorkerOk(p);
    expect(storedOffsets(p, sid(1))?.files['agent-old.jsonl']).toBeUndefined();
    expect(storedOffsets(p, sid(1))?.files['main']).toBeDefined();
    expect(encodeFolderName(p.root)).toMatch(/^-/);
  });
});
