import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { NAMES, err } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as queueFiles from '../src/capture/queue.js';
import * as sessionSource from '../src/capture/session-source.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { runGit } from '../../../tests/helpers/git.js';
import { storedEvents, storedFile } from '../../../tests/helpers/session-capture.js';
import { appendSourceFile, assistantEntry, inProcessRunner, jsonl, summaryEntry, text, userEntry, uuid } from '../../../tests/helpers/transcript.js';
import {
  errorCodes, linkSession, queue, queueNames, runWorker, runWorkerOk, sourceFolderFor, testSourceRoot, turn,
  workerEnv, writeSession, writeSubagent,
} from '../../../tests/helpers/worker-fixture.js';
import { archivePath } from '../src/guards.js';
import { writeConsentMark } from '../src/capture/consent.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { readState } from '../src/store/state.js';
import { withLock } from '../src/lock.js';
import { ok } from '@internal/contract';
import { DatabaseSync } from 'node:sqlite';
import { appendFixtureTombstone } from '../../../tests/helpers/record-fixture.js';
import { encodeFolderName } from '../src/capture/source-root.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { readTombstones } from '../src/store/tombstones.js';
import { MAX_BATCH_EVENTS } from '../src/store/writer.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(() => rmSync(p.root, { recursive: true }));

const sid = (n: number): SessionId => uuid(1_000 + n) as SessionId;
const header = (id: SessionId) => unwrap(findHeader(p, id));
const pidFile = () => join(p.root, archivePath(NAMES.workerPid));

describe('managed capture', () => {
  const yes = '2026-12-14T00:00:00.000Z';
  const old = '2026-12-13T23:59:59.999Z';
  const markId = 'a'.repeat(32);
  function consent(state = 'on', id = markId) {
    const path = join(p.root, 'fixture-consent.json');
    writeFileSync(path, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
      [join(p.root, NAMES.gitDir)]: { state, id, at: yes },
    } }), { mode: 0o600 });
    return { ...workerEnv(p), [NAMES.consentFileEnv]: path };
  }

  function marked() {
    const env = consent();
    unwrap(writeConsentMark(p, SESSION, markId));
    return env;
  }

  async function capture(env: NodeJS.ProcessEnv) {
    queue(p, 'Stop', SESSION);
    return unwrap(await runWorker(p, {}, env));
  }

  async function expectRefused(env: NodeJS.ProcessEnv) {
    expect(await capture(env)).toMatchObject({ refused: 1 });
    expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
    expect(queueNames(p)).toEqual([]);
    expect(errorCodes(p)).toEqual([]);
  }

  it('stores entries at and after the yes even when the mark comes later', async () => {
    const env = marked();
    const source = writeSession(p.root, SESSION, [userEntry(1, 'first', { timestamp: yes }, p.root)]);
    expect(await capture(env)).toMatchObject({ done: 1 });
    appendSourceFile(source, jsonl([userEntry(2, 'resumed', { timestamp: '2026-12-14T02:00:01+02:00' }, p.root)]));
    expect(await capture(env)).toMatchObject({ done: 1 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['first', 'resumed']);
  });

  it('refuses a marked copy with entries from before the yes', async () => {
    const env = marked();
    writeSession(p.root, SESSION, [userEntry(1, 'copied', { timestamp: old, forkedFrom: { sessionId: sid(1) } }, p.root)]);
    await expectRefused(env);
  });

  it('checks the whole transcript before it writes the first batch', async () => {
    const env = marked();
    const fresh = Array.from({ length: MAX_BATCH_EVENTS }, (_, i) => userEntry(i + 1, 'fresh', { timestamp: yes }, p.root));
    const stale = userEntry(MAX_BATCH_EVENTS + 1, 'old', { timestamp: old }, p.root);
    writeSession(p.root, SESSION, [...fresh, stale]);
    await expectRefused(env);
  });

  it('checks the subagent before it writes any part of a new session', async () => {
    const env = marked();
    const main = Array.from({ length: MAX_BATCH_EVENTS + 1 }, (_, i) => userEntry(i + 1, 'fresh', { timestamp: yes }, p.root));
    const source = writeSession(p.root, SESSION, main);
    writeSubagent(dirname(source), SESSION, 'agent-fixture.jsonl', [userEntry(3_000, 'old', { timestamp: old }, p.root)]);
    await expectRefused(env);
  });

  it('writes nothing if the managed session exceeds the subagent limit', async () => {
    const env = marked();
    const main = writeSession(p.root, SESSION, turn(p.root, 1));
    for (let i = 0; i < 1_000; i += 1) writeSubagent(dirname(main), SESSION, `agent-${i}.jsonl`, []);
    writeSubagent(dirname(main), SESSION, 'agent-last.jsonl', [userEntry(3, 'old', { timestamp: old }, p.root)]);
    expect(await capture(env)).toMatchObject({ invalid: 1 });
    expect(errorCodes(p)).toEqual(['INPUT_TOO_LARGE']);
    expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
  });

  it('keeps the first capture and refuses a later batch with an old entry', async () => {
    const env = marked();
    const source = writeSession(p.root, SESSION, turn(p.root, 1));
    expect(await capture(env)).toMatchObject({ done: 1 });
    const before = storedEvents(p, SESSION);
    appendSourceFile(source, jsonl([...turn(p.root, 2), userEntry(5, 'old', { timestamp: old }, p.root)]));
    expect(await capture(env)).toMatchObject({ refused: 1 });
    expect(storedEvents(p, SESSION)).toEqual(before);
  });

  it.each([undefined, 'bad', '2026-12-14T00:00:02', '2026-12-14T00:00:02Z\n', '2026-12-32T00:00:02Z', '2026-02-30T00:00:02Z'])('refuses stored text with an invalid time: %s', async timestamp => {
    const env = marked();
    writeSession(p.root, SESSION, [userEntry(1, 'question', { timestamp }, p.root)]);
    await expectRefused(env);
  });

  it('refuses a broken time even on an entry that does not give text', async () => {
    const env = marked();
    writeSession(p.root, SESSION, [...turn(p.root, 1), { type: 'file-history-snapshot', timestamp: null }]);
    await expectRefused(env);
  });

  it('skips and counts untimed summaries but keeps a timed compact summary', async () => {
    const env = marked();
    writeSession(p.root, SESSION, [...turn(p.root, 1), summaryEntry('untimed'),
      userEntry(3, 'compact', { isCompactSummary: true }, p.root), { type: 'file-history-snapshot' }, '{']);
    expect(await capture(env)).toMatchObject({ done: 1, skippedSummaries: 1 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['question 1', 'answer 1', 'compact']);
  });

  it('does not refuse an empty marked source', async () => {
    const env = marked();
    writeSession(p.root, SESSION, []);
    expect(await capture(env)).toMatchObject({ refused: 0 });
    expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
  });

  it('drops an unmarked queue item and does not backfill either source', async () => {
    const env = consent();
    writeSession(p.root, SESSION, turn(p.root, 1));
    writeSession(p.root, sid(1), turn(p.root, 2));
    queue(p, 'SessionStart', SESSION);

    expect(await runWorker(p, {}, env)).toMatchObject({ ok: true, value: { refused: 1 } });
    expect(queueNames(p)).toEqual([]);
    expect(errorCodes(p)).toEqual([]);
    expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
    expect(findHeader(p, sid(1))).toEqual(err('NOT_FOUND'));
  });

  it('accepts a resumed marked session, including a subagent, only under the same yes', async () => {
    const env = consent();
    unwrap(writeConsentMark(p, SESSION, 'a'.repeat(32)));
    const path = writeSession(p.root, SESSION, turn(p.root, 1));
    writeSubagent(dirname(path), SESSION, 'agent-fixture.jsonl', turn(p.root, 2));
    queue(p, 'Stop', SESSION);
    await runWorker(p, {}, env);
    expect(storedEvents(p, SESSION).some(event => String(event.agent) === 'sub:fixture')).toBe(true);

    appendSourceFile(path, jsonl(turn(p.root, 3)));
    const before = storedEvents(p, SESSION).length;
    consent('off');
    consent('on', 'b'.repeat(32));
    queue(p, 'Stop', SESSION);
    expect((await runWorker(p, {}, env))).toMatchObject({ ok: true, value: { refused: 1 } });
    expect(storedEvents(p, SESSION)).toHaveLength(before);
  });

  it('keeps the next item after consent changes and lets the new worker store it', async () => {
    const env = consent();
    const next = sid(2);
    const nextId = 'b'.repeat(32);
    unwrap(writeConsentMark(p, SESSION, 'a'.repeat(32)));
    unwrap(writeConsentMark(p, next, nextId));
    writeSession(p.root, SESSION, turn(p.root, 1));
    writeSession(p.root, next, turn(p.root, 2));
    queue(p, 'Stop', SESSION);
    const result = await runWorker(p, { pause: step => {
      if (step !== 'published') return;
      consent('off');
      consent('on', nextId);
      queue(p, 'Stop', next);
    } }, env);
    expect({ result, queued: queueNames(p).length, codes: errorCodes(p) }).toEqual({
      result: err('NOT_ACTIVE'), queued: 1, codes: [],
    });
    expect(findHeader(p, next)).toEqual(err('NOT_FOUND'));
    expect(await runWorker(p, {}, env)).toMatchObject({ ok: true, value: { done: 1, refused: 0 } });
    expect(storedEvents(p, next)).toHaveLength(2);
    expect(queueNames(p)).toEqual([]);
  });

  it('continues a stored managed session that grows past the subagent limit', async () => {
    const env = marked();
    const main = writeSession(p.root, SESSION, turn(p.root, 1));
    expect(await capture(env)).toMatchObject({ done: 1 });
    for (let i = 0; i <= 1_000; i += 1) writeSubagent(dirname(main), SESSION, `agent-${i}.jsonl`, []);
    appendSourceFile(main, jsonl(turn(p.root, 2)));
    expect(await capture(env)).toMatchObject({ done: 1 });
    expect(storedEvents(p, SESSION)).toHaveLength(4);
    expect(errorCodes(p)).toEqual([]);
  });

  it('keeps the new item if the old worker cannot read it', async () => {
    const env = marked();
    const next = sid(2);
    const nextId = 'b'.repeat(32);
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    unwrap(writeConsentMark(p, next, nextId));
    writeSession(p.root, next, turn(p.root, 2));
    const read = vi.spyOn(queueFiles, 'readQueueItem');
    try {
      const result = await runWorker(p, { pause: step => {
        if (step !== 'published') return;
        consent('on', nextId);
        queue(p, 'Stop', next);
        read.mockReturnValueOnce(err('IO_ERROR'));
      } }, env);
      expect(result).toEqual(err('NOT_ACTIVE'));
      expect(queueNames(p)).toHaveLength(1);
      expect(errorCodes(p)).toEqual([]);
    } finally {
      read.mockRestore();
    }
    expect(unwrap(await runWorker(p, {}, env)).done).toBe(1);
    expect(storedEvents(p, next)).toHaveLength(2);
  });

  it('keeps the second queued item when both items have the old mark', async () => {
    const env = consent();
    const next = sid(2);
    const queuedAt = Date.now();
    for (const [i, id] of [SESSION, next].entries()) {
      unwrap(writeConsentMark(p, id, 'a'.repeat(32)));
      writeSession(p.root, id, turn(p.root, i + 1));
      queue(p, 'Stop', id, { queuedAt: queuedAt + i });
    }
    const changed = () => consent('on', 'b'.repeat(32));
    const result = await runWorker(p, { pause: step => { if (step === 'published') changed(); } }, env);
    expect({ result, queued: queueNames(p).length, codes: errorCodes(p) }).toEqual({
      result: err('NOT_ACTIVE'), queued: 1, codes: [],
    });
    expect(findHeader(p, next)).toEqual(err('NOT_FOUND'));
  });

  it.each(['NOT_FOUND', 'IO_ERROR'] as const)('keeps the group and writes no log if consent ends before a %s outcome', async code => {
    const env = marked();
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    const names = queueNames(p);
    const locate = vi.spyOn(sessionSource, 'findSession').mockImplementationOnce(() => {
      consent('off');
      return err(code);
    });
    try {
      const result = await runWorker(p, {}, env);
      expect({ result, names: queueNames(p), codes: errorCodes(p) }).toEqual({ result: err('NOT_ACTIVE'), names, codes: [] });
    } finally {
      locate.mockRestore();
    }
  });

  const stateBytes = () => readFileSync(join(p.root, archivePath(NAMES.state)));

  it.each(['raised', 'over bound', 'claimed'] as const)('leaves the %s queue and state alone if consent ends at the claim lock', async kind => {
    await runWorkerOk(p);
    const env = consent();
    queue(p, 'Stop', SESSION);
    if (kind === 'over bound') queue(p, 'Stop', sid(2));
    else unwrap(queueFiles.raiseOverflow(p));
    if (kind === 'claimed') unwrap(withLock(p, 0, 2_000, () => queueFiles.claimOverflow(p)));
    const names = queueNames(p);
    const before = stateBytes();
    const listing = vi.spyOn(queueFiles, 'listQueue');
    let ended = false;
    try {
      const result = await runWorker(p, { queueBound: 1, clock: () => {
        if (!ended && listing.mock.calls.length > 0) {
          ended = true;
          consent('off');
        }
        return 0;
      } }, env);
      expect({ ended, result, names: queueNames(p), sameState: stateBytes().equals(before), codes: errorCodes(p) }).toEqual({
        ended: true, result: err('NOT_ACTIVE'), names, sameState: true, codes: [],
      });
    } finally {
      listing.mockRestore();
    }
  });

  it('leaves the raised flag if consent ends before the claim', async () => {
    await runWorkerOk(p);
    const env = consent();
    queue(p, 'Stop', SESSION);
    queue(p, 'Stop', sid(2));
    const raise = queueFiles.raiseOverflow;
    const raised = vi.spyOn(queueFiles, 'raiseOverflow').mockImplementationOnce(project => {
      const result = raise(project);
      consent('off');
      return result;
    });
    try {
      expect(await runWorker(p, { queueBound: 1 }, env)).toEqual(err('NOT_ACTIVE'));
      expect(unwrap(queueFiles.listQueue(p))).toMatchObject({ overflow: true, claimed: false });
      expect(unwrap(readState(p)).overflow).toBeNull();
    } finally {
      raised.mockRestore();
    }
  });

  it('does not start overflow state if consent ends after the claim', async () => {
    await runWorkerOk(p);
    const env = consent();
    queue(p, 'Stop', SESSION);
    unwrap(queueFiles.raiseOverflow(p));
    const claim = queueFiles.claimOverflow;
    const claimed = vi.spyOn(queueFiles, 'claimOverflow').mockImplementationOnce(project => {
      const result = claim(project);
      consent('off');
      return result;
    });
    try {
      const result = await runWorker(p, {}, env);
      expect({ result, overflow: unwrap(readState(p)).overflow }).toEqual({ result: err('NOT_ACTIVE'), overflow: null });
    } finally {
      claimed.mockRestore();
    }
  });

  it('writes no log or state if a scan fails after consent ends', async () => {
    const env = marked();
    const path = writeSession(p.root, SESSION, turn(p.root, 1));
    expect(await capture(env)).toMatchObject({ done: 1 });
    appendSourceFile(path, jsonl(turn(p.root, 2)));
    unwrap(queueFiles.raiseOverflow(p));
    let before: Buffer | undefined;
    const result = await runWorker(p, { runner: { ...inProcessRunner, redact: () => {
      before = stateBytes();
      consent('off');
      return Promise.resolve(err('IO_ERROR'));
    } } }, env);
    expect({ result, sameState: before?.equals(stateBytes()), codes: errorCodes(p) }).toEqual({
      result: err('NOT_ACTIVE'), sameState: true, codes: [],
    });
  });

  it('does not add text from an old session during caught-up overflow work', async () => {
    const old = writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    appendSourceFile(old, jsonl(turn(p.root, 2)));
    writeSubagent(dirname(old), SESSION, 'agent-fixture.jsonl', turn(p.root, 3));
    const env = consent();
    const fresh = sid(3);
    unwrap(writeConsentMark(p, fresh, 'a'.repeat(32)));
    writeSession(p.root, fresh, turn(p.root, 4));
    queue(p, 'SessionStart', fresh);
    queue(p, 'SubagentStop', SESSION, { bound: 1 });
    const result = await runWorker(p, {}, env);
    expect(result.ok).toBe(true);
    expect(storedEvents(p, SESSION)).toHaveLength(2);
    expect(queueNames(p)).toEqual([]);
  });

  it('does not repair the store if consent ends at the pid claim', async () => {
    const env = consent();
    queue(p, 'Stop', SESSION);
    const options = { pid: { clock: () => { consent('off'); return Date.now(); } } };
    expect(await runWorker(p, options, env)).toEqual(err('NOT_ACTIVE'));
    expect(readState(p)).toEqual(err('NOT_FOUND'));
    expect(queueNames(p)).toHaveLength(1);
    expect(existsSync(pidFile())).toBe(false);
  });

  it('keeps stale queue temp files if consent ends after the queue listing', async () => {
    const env = consent();
    queue(p, 'Stop', SESSION);
    const temp = join(p.root, archivePath(NAMES.queueDir), `${NAMES.queueTempPrefix}fixture`);
    writeFileSync(temp, '', { mode: 0o600 });
    utimesSync(temp, 1, 1);
    const list = queueFiles.listQueue;
    let listings = 0;
    const listed = vi.spyOn(queueFiles, 'listQueue').mockImplementation((...args) => {
      const result = list(...args);
      listings += 1;
      if (listings === 2) consent('off');
      return result;
    });
    try {
      expect(await runWorker(p, {}, env)).toEqual(err('NOT_ACTIVE'));
      expect(existsSync(temp)).toBe(true);
      expect(queueNames(p)).toHaveLength(2);
      expect(existsSync(pidFile())).toBe(false);
    } finally {
      listed.mockRestore();
    }
  });

  it('does not expire a stored session if consent ends after the queue outcome', async () => {
    writeFileSync(join(p.root, archivePath(NAMES.config)), '{"retention_days":30}', { mode: 0o600 });
    captureIndexed(p, sid(9), [{ text: 'old turn', ts: '2026-01-01T00:00:00Z' }]);
    const env = marked();
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    const remove = queueFiles.removeQueueEntries;
    const removed = vi.spyOn(queueFiles, 'removeQueueEntries').mockImplementationOnce((...args) => {
      const result = remove(...args);
      consent('off');
      return result;
    });
    try {
      expect(await runWorker(p, { now: () => Date.UTC(2026, 11, 15) }, env)).toEqual(err('NOT_ACTIVE'));
      expect(unwrap(readTombstones(p))).toEqual([]);
      expect(existsSync(pidFile())).toBe(false);
    } finally {
      removed.mockRestore();
    }
  });

  it('leaves stale index files alone when consent ends inside the retention pass', async () => {
    writeFileSync(join(p.root, archivePath(NAMES.config)), '{"retention_days":30}', { mode: 0o600 });
    const env = marked();
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    const stale = join(p.root, archivePath(`${NAMES.indexPrefix}9${NAMES.databaseSuffix}`));
    const now = () => {
      writeFileSync(stale, '', { mode: 0o600 });
      consent('off');
      return Date.UTC(2026, 11, 15);
    };
    expect(await runWorker(p, { now }, env)).toEqual(err('NOT_ACTIVE'));
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(pidFile())).toBe(false);
  });

  it('stores only current marked sessions that lost their items at a full queue, one page per run', async () => {
    const env = consent();
    const ids = [sid(1), sid(2), sid(3), sid(4), sid(5)];
    for (const [i, id] of ids.entries()) {
      writeSession(p.root, id, turn(p.root, i + 1));
      if (i < 4) unwrap(writeConsentMark(p, id, i === 2 ? 'b'.repeat(32) : markId));
    }
    unwrap(appendFixtureTombstone(p, { n: 1, session_id: sid(4), deleted_at: yes, reason: 'forget' }));
    queue(p, 'Stop', SESSION);
    expect(queue(p, 'SessionStart', sid(1), { bound: 1 })).toBe('overflow');
    const options = { maxRounds: 1, backfillLimits: { files: 1, bytes: 1_024 } };
    const locate = vi.spyOn(sessionSource, 'locateSession');
    try {
      expect((await runWorker(p, options, env)).ok).toBe(true);
      expect(unwrap(readState(p)).overflow?.backfill[NAMES.marksDir]).toMatchObject({ complete: false });
      expect(locate.mock.calls).toHaveLength(1);
      expect(await runWorker(p, options, consent('off'))).toEqual(err('NOT_ACTIVE'));
      expect(locate.mock.calls).toHaveLength(1);
      const resumed = consent();
      for (let page = 0; page < 3; page += 1) unwrap(await runWorker(p, options, resumed));
      expect(locate.mock.calls.map(call => call[3]).toSorted()).toEqual([sid(1), sid(2)]);
      expect(ids.map(id => findHeader(p, id).ok)).toEqual([true, true, false, false, false]);
      expect(unwrap(readState(p)).overflow).toBeNull();
    } finally {
      locate.mockRestore();
    }
  });

  it('keeps the managed mark cursor before a session when Git gives no answer', async () => {
    const env = marked();
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', sid(1));
    unwrap(queueFiles.raiseOverflow(p));
    const locate = vi.spyOn(sessionSource, 'locateSession').mockReturnValueOnce(err('GIT_FAILED'));
    try {
      expect((await runWorker(p, {}, env)).ok).toBe(true);
      expect(errorCodes(p)).toEqual(['GIT_FAILED']);
      expect(locate.mock.calls[0]?.[5]).toEqual({ requireAll: true });
      expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
      expect(unwrap(readState(p)).overflow?.backfill).toEqual({});
      expect((await runWorker(p, {}, env)).ok).toBe(true);
      expect(findHeader(p, SESSION).ok).toBe(true);
    } finally {
      locate.mockRestore();
    }
  });

  it('stops an overflow scan without advancing its position when consent changes', async () => {
    const env = consent();
    unwrap(writeConsentMark(p, SESSION, 'a'.repeat(32)));
    const source = writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    expect(unwrap(await runWorker(p, {}, env)).done).toBe(1);
    appendSourceFile(source, jsonl(turn(p.root, 2)));
    unwrap(queueFiles.raiseOverflow(p));
    const result = await runWorker(p, { runner: { ...inProcessRunner, redact: (text, cap) => {
      consent('on', 'b'.repeat(32));
      return inProcessRunner.redact(text, cap);
    } } }, env);
    expect(result).toEqual(err('NOT_ACTIVE'));
    expect(unwrap(readState(p)).overflow).toMatchObject({ after_session_id: null, catchup_complete: false });
    expect(storedEvents(p, SESSION)).toHaveLength(2);
    expect(errorCodes(p)).toEqual([]);
  });

  it('resumes an overflow scan after the consent file was unreadable between batches', async () => {
    const env = marked();
    const source = writeSession(p.root, SESSION, turn(p.root, 1));
    expect(await capture(env)).toMatchObject({ done: 1 });
    const more = Array.from({ length: MAX_BATCH_EVENTS + 1 }, (_, i) => userEntry(i + 3, 'text', { timestamp: yes }, p.root));
    appendSourceFile(source, jsonl(more));
    unwrap(queueFiles.raiseOverflow(p));
    const result = await runWorker(p, { pause: step => {
      if (step === 'published') chmodSync(env[NAMES.consentFileEnv], 0o644);
    } }, env);
    expect(result).toEqual(err('NOT_ACTIVE'));
    expect(header(SESSION).event_count).toBe(2 + MAX_BATCH_EVENTS);
    chmodSync(env[NAMES.consentFileEnv], 0o600);
    expect(unwrap(await runWorker(p, {}, env)).outcome).toBe('ran');
    expect(header(SESSION).event_count).toBe(2 + more.length);
    expect(unwrap(readState(p)).overflow).toBeNull();
  });

  it('keeps the item when consent changes immediately before the first write', async () => {
    const env = consent();
    unwrap(writeConsentMark(p, SESSION, 'a'.repeat(32)));
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    const result = await runWorker(p, { onStep: step => {
      if (step === 'generation') {
        consent('off');
        consent('on', 'b'.repeat(32));
      }
    } }, env);
    expect({ result, queued: queueNames(p).length, codes: errorCodes(p) }).toEqual({
      result: err('NOT_ACTIVE'), queued: 1, codes: [],
    });
    expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
  });

});

describe('one session', () => {
  it('stores an untimed summary in stand-alone capture', async () => {
    writeSession(p.root, SESSION, [...turn(p.root, 1), summaryEntry('untimed')]);
    queue(p, 'Stop', SESSION);
    expect(await runWorkerOk(p)).toMatchObject({ done: 1, skippedSummaries: 0 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['question 1', 'answer 1', 'untimed']);
  });

  it('captures a Stop item, removes it and leaves no pid file', async () => {
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    const report = await runWorkerOk(p);
    expect(report).toMatchObject({ outcome: 'ran', done: 1, invalid: 0 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['question 1', 'answer 1']);
    expect(header(SESSION)).toMatchObject({ status: 'open', cwd_rel: '.', title: 'question 1' });
    expect(queueNames(p)).toEqual([]);
    expect(existsSync(pidFile())).toBe(false);
  });

  it('stores each event once when the same item runs twice', async () => {
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    expect(storedEvents(p, SESSION)).toHaveLength(2);
  });

  it('sets ended_at on a SessionEnd item and reopens the status on a later Stop', async () => {
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'SessionEnd', SESSION);
    await runWorkerOk(p);
    expect(header(SESSION)).toMatchObject({ status: 'ended' });
    expect(header(SESSION).ended_at).not.toBeNull();
    const endedAt = header(SESSION).ended_at;
    appendSourceFile(join(sourceFolderFor(p.root), `${SESSION}.jsonl`), jsonl(turn(p.root, 2)));
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    expect(header(SESSION)).toMatchObject({ status: 'open', ended_at: endedAt, event_count: 4 });
  });

  it('captures subagent files with the sub tag and ignores a file name that is not an agent name', async () => {
    const folder = sourceFolderFor(p.root);
    writeSession(p.root, SESSION, turn(p.root, 1));
    writeSubagent(folder, SESSION, 'agent-a1.jsonl', turn(p.root, 2, 'sub question', 'sub answer'));
    writeSubagent(folder, SESSION, 'agent-bad name.jsonl', turn(p.root, 3, 'refused', 'refused'));
    writeSubagent(folder, SESSION, 'notes.jsonl', turn(p.root, 4, 'refused', 'refused'));
    queue(p, 'SubagentStop', SESSION, { agentId: 'a1' });
    await runWorkerOk(p);
    const events = storedEvents(p, SESSION);
    expect(events.filter(event => String(event.agent) === 'sub:a1').map(event => event.text)).toEqual(['sub question', 'sub answer']);
    expect(events.map(event => event.text)).not.toContain('refused');
    expect(storedFile(p, SESSION, 'agent-a1.jsonl')).toBeDefined();
  });

  it('gives a fork its own record with forked_from', async () => {
    writeSession(p.root, SESSION, turn(p.root, 1));
    writeSession(p.root, sid(2), [userEntry(1, 'forked prompt', { forkedFrom: { sessionId: SESSION } }, p.root)]);
    queue(p, 'Stop', SESSION);
    queue(p, 'Stop', sid(2));
    await runWorkerOk(p);
    expect(header(sid(2)).forked_from).toBe(SESSION);
    expect(header(SESSION).forked_from).toBeNull();
  });

  it('finds a session that started in a subfolder by the first entry cwd', async () => {
    const sub = join(p.root, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    writeSession(sub, SESSION, turn(sub, 1));
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    expect(header(SESSION).cwd_rel).toBe(join('packages', 'app'));
  });

  it('captures a final line that Claude Code writes 300 ms after the hook, by the tail recheck', async () => {
    const path = writeSession(p.root, SESSION, [userEntry(1, 'first line', {}, p.root)]);
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    // The next Stop hook comes before the last line is on disk. The line follows 300 ms later.
    queue(p, 'Stop', SESSION);
    const timer = setTimeout(() => appendSourceFile(path, jsonl([assistantEntry(2, [text('late answer')], {}, p.root)])), 300);
    const started = Date.now();
    await runWorkerOk(p, { sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), tailRechecks: 3, tailWaitMs: 250 });
    clearTimeout(timer);
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['first line', 'late answer']);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('holds no lock while it waits between the tail rechecks', async () => {
    writeSession(p.root, SESSION, [userEntry(1, 'only line', {}, p.root)]);
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    queue(p, 'Stop', SESSION);
    const free: boolean[] = [];
    await runWorkerOk(p, {
      sleep: () => { free.push(withLock(p, 0, 2_000, () => ok(true)).ok); return Promise.resolve(); },
    });
    expect(free.length).toBeGreaterThan(0);
    expect(free.every(Boolean)).toBe(true);
  });
});

describe('tail recheck by time', () => {
  it('picks up a line that appears while the worker waits', async () => {
    const path = writeSession(p.root, SESSION, [userEntry(1, 'first', {}, p.root)]);
    // The first parse stores the first turn. The late line shows in a recheck of a second item, found by timing.
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    let calls = 0;
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p, {
      sleep: () => {
        calls += 1;
        if (calls === 2) appendSourceFile(path, jsonl([assistantEntry(2, [text('late')], {}, p.root)]));
        return Promise.resolve();
      },
    });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['first', 'late']);
    expect(calls).toBe(2);
  });
});

describe('head per checkout', () => {
  it('records the HEAD of the checkout named in each item', async () => {
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    const worktree = join(dirname(p.root), 'main');
    runGit(p.root, ['worktree', 'add', '-b', 'side', worktree]);
    runGit(worktree, ['commit', '--allow-empty', '-m', 'side work']);
    const primaryHead = runGit(p.root, ['rev-parse', 'HEAD']).trim();
    const linkedHead = runGit(worktree, ['rev-parse', 'HEAD']).trim();
    expect(linkedHead).not.toBe(primaryHead);
    // The primary session starts in a subfolder. The linked session starts in a worktree at an unrelated path.
    const sub = join(p.root, 'sub');
    mkdirSync(sub);
    writeSession(sub, sid(1), turn(sub, 1));
    writeSession(worktree, sid(2), turn(worktree, 2));
    queue(p, 'Stop', sid(1), { checkout: 'p' });
    queue(p, 'Stop', sid(2), { checkout: 'l:main' });
    await runWorkerOk(p);
    expect(new Set(storedEvents(p, sid(1)).map(event => event.head))).toEqual(new Set([primaryHead]));
    expect(new Set(storedEvents(p, sid(2)).map(event => event.head))).toEqual(new Set([linkedHead]));
    expect(header(sid(2)).cwd_rel).toBe('.');
    rmSync(worktree, { recursive: true });
  });

  it('records a null head for an item with no checkout or a checkout that is gone', async () => {
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    writeSession(p.root, sid(1), turn(p.root, 1));
    writeSession(p.root, sid(2), turn(p.root, 2));
    queue(p, 'Stop', sid(1), { checkout: null });
    queue(p, 'Stop', sid(2), { checkout: 'l:gone' });
    await runWorkerOk(p);
    expect(storedEvents(p, sid(1)).every(event => event.head === null)).toBe(true);
    expect(storedEvents(p, sid(2)).every(event => event.head === null)).toBe(true);
  });
});

describe('invalid items', () => {
  it('drops an item whose session has no source, logs the code and writes nothing', async () => {
    queue(p, 'Stop', SESSION);
    const report = await runWorkerOk(p);
    expect(report.invalid).toBe(1);
    expect(queueNames(p)).toEqual([]);
    expect(errorCodes(p)).toEqual(['NOT_FOUND']);
    expect(existsSync(join(p.root, archivePath(NAMES.sessionsDir)))).toBe(false);
  });

  it('drops an item whose source is a link, and never reads the target', async () => {
    const outside = join(dirname(p.root), 'outside.jsonl');
    writeFileSync(outside, jsonl(turn(p.root, 1)));
    linkSession(sourceFolderFor(p.root), SESSION, outside);
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    expect(errorCodes(p)).toEqual(['UNTRUSTED_FILE']);
    expect(existsSync(join(p.root, archivePath(NAMES.sessionsDir)))).toBe(false);
    unlinkSync(outside);
  });

  it('drops an item whose source is not a regular file', async () => {
    mkdirSync(join(sourceFolderFor(p.root), `${SESSION}.jsonl`));
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    expect(errorCodes(p)).toEqual(['UNTRUSTED_FILE']);
  });

  it('drops an item whose first entry cwd resolves to another project', async () => {
    const other = unwrap(checkActiveProject(initializedRoot(true)));
    writeSession(other.root, SESSION, turn(other.root, 1), sourceFolderFor(p.root));
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    expect(errorCodes(p)).toEqual(['NOT_A_PROJECT']);
    expect(existsSync(join(p.root, archivePath(NAMES.sessionsDir)))).toBe(false);
    rmSync(other.root, { recursive: true });
  });

  it('drops an item whose first entry has no usable cwd', async () => {
    writeSession(p.root, SESSION, ['{"type":"user"}']);
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    expect(errorCodes(p)).toEqual(['NOT_A_PROJECT']);
  });

  describe('a session that starts before its file has a cwd', () => {
    const early = { type: 'mode', mode: 'normal', sessionId: SESSION };
    const DAY_MS = 24 * 60 * 60 * 1_000;

    it.each([
      ['an entry with no cwd', [early]],
      ['no entry', []],
    ])('is no error with %s, and the next capture takes it', async (_label, entries) => {
      const source = writeSession(p.root, SESSION, entries);
      queue(p, 'SessionStart', SESSION);
      expect(await runWorkerOk(p)).toMatchObject({ done: 0, invalid: 0 });
      expect(errorCodes(p)).toEqual([]);
      expect(queueNames(p)).toHaveLength(1);

      appendSourceFile(source, jsonl(turn(p.root, 1)));
      queue(p, 'Stop', SESSION);
      expect(await runWorkerOk(p)).toMatchObject({ done: 2, invalid: 0 });
      expect(storedEvents(p, SESSION)).toHaveLength(2);
      expect(errorCodes(p)).toEqual([]);
      expect(queueNames(p)).toEqual([]);
    });

    it('is taken by the capture of another session when it has no later event of its own', async () => {
      const source = writeSession(p.root, SESSION, [early]);
      queue(p, 'SessionStart', SESSION);
      await runWorkerOk(p);
      appendSourceFile(source, jsonl(turn(p.root, 1)));
      writeSession(p.root, sid(1), turn(p.root, 2));
      queue(p, 'Stop', sid(1));
      expect(await runWorkerOk(p)).toMatchObject({ done: 2 });
      expect(storedEvents(p, SESSION)).toHaveLength(2);
    });

    it.each([
      ['starts the catch-up when it is new', 0, 4],
      ['does not repeat the catch-up while it waits', 2 * 60 * 60 * 1_000, 2],
    ])('%s', async (_label, ageMs, events) => {
      const known = writeSession(p.root, sid(1), turn(p.root, 2));
      queue(p, 'Stop', sid(1));
      await runWorkerOk(p);
      appendSourceFile(known, jsonl(turn(p.root, 3)));
      writeSession(p.root, SESSION, [early]);
      queue(p, 'SessionStart', SESSION, { queuedAt: Date.now() - ageMs });
      expect(await runWorkerOk(p)).toMatchObject({ done: 0, invalid: 0 });
      expect(storedEvents(p, sid(1))).toHaveLength(events);
    });

    it.each(['Stop', 'SessionEnd'] as const)('is an error when it has no cwd at its %s', async event => {
      writeSession(p.root, SESSION, [early]);
      queue(p, 'SessionStart', SESSION);
      await runWorkerOk(p);
      queue(p, event, SESSION);
      expect(await runWorkerOk(p)).toMatchObject({ done: 0, invalid: 2 });
      expect(errorCodes(p)).toEqual(['NOT_A_PROJECT']);
      expect(queueNames(p)).toEqual([]);
    });

    it('is an error when it has no cwd a day after its start', async () => {
      writeSession(p.root, SESSION, [early]);
      queue(p, 'SessionStart', SESSION, { queuedAt: Date.now() - DAY_MS - 60_000 });
      expect(await runWorkerOk(p)).toMatchObject({ invalid: 1 });
      expect(errorCodes(p)).toEqual(['NOT_A_PROJECT']);
      expect(queueNames(p)).toEqual([]);
    });

    const beforeTheFile = [
      ['no file', () => { testSourceRoot(); return workerEnv(p); }],
      ['no source root', () => ({ ...workerEnv(p), HOME: join(p.root, 'no-home') })],
    ] as const;

    it.each(beforeTheFile)('is no error with %s, and a later Stop takes the file that came', async (_label, envBefore) => {
      queue(p, 'SessionStart', SESSION);
      expect(await runWorker(p, {}, envBefore())).toMatchObject({ ok: true, value: { done: 0, invalid: 0 } });
      expect(errorCodes(p)).toEqual([]);
      expect(queueNames(p)).toHaveLength(1);

      writeSession(p.root, SESSION, turn(p.root, 1));
      queue(p, 'Stop', SESSION);
      expect(await runWorkerOk(p)).toMatchObject({ done: 2, invalid: 0 });
      expect(storedEvents(p, SESSION)).toHaveLength(2);
      expect(errorCodes(p)).toEqual([]);
      expect(queueNames(p)).toEqual([]);
    });

    it.each(beforeTheFile)('is one error a day after its start with %s', async (_label, envBefore) => {
      const env = envBefore();
      queue(p, 'SessionStart', SESSION, { queuedAt: Date.now() - DAY_MS - 60_000 });
      expect(await runWorker(p, {}, env)).toMatchObject({ ok: true, value: { invalid: 1 } });
      await runWorker(p, {}, env);
      expect(errorCodes(p)).toEqual(['NOT_FOUND']);
      expect(queueNames(p)).toEqual([]);
    });

    it.each(['Stop', 'SessionEnd'] as const)('is an error when it has no file at its %s', async event => {
      testSourceRoot();
      queue(p, 'SessionStart', SESSION);
      await runWorkerOk(p);
      queue(p, event, SESSION);
      expect(await runWorkerOk(p)).toMatchObject({ done: 0, invalid: 2 });
      expect(errorCodes(p)).toEqual(['NOT_FOUND']);
      expect(queueNames(p)).toEqual([]);
    });

    it('is an error at once when its first lines can no longer give a cwd', async () => {
      writeSession(p.root, SESSION, Array<Record<string, unknown>>(16).fill(early));
      queue(p, 'SessionStart', SESSION);
      expect(await runWorkerOk(p)).toMatchObject({ invalid: 1 });
      expect(errorCodes(p)).toEqual(['NOT_A_PROJECT']);
    });

    it('is an error at once when it has the cwd of another folder', async () => {
      const other = unwrap(checkActiveProject(initializedRoot(true)));
      writeSession(other.root, SESSION, turn(other.root, 1), sourceFolderFor(p.root));
      queue(p, 'SessionStart', SESSION);
      expect(await runWorkerOk(p)).toMatchObject({ invalid: 1 });
      expect(errorCodes(p)).toEqual(['NOT_A_PROJECT']);
      rmSync(other.root, { recursive: true });
    });
  });

  it('takes the cwd of a later entry when the first entries are summaries', async () => {
    writeSession(p.root, SESSION, [{ type: 'summary', summary: 'earlier work', leafUuid: uuid(0) }, ...turn(p.root, 1)]);
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    expect(storedEvents(p, SESSION).length).toBeGreaterThan(0);
  });

  it.each([
    ['a bad version', { v: 2, event: 'Stop', session_id: SESSION, agent_id: null, checkout: 'p', at: '2026-12-14T00:00:00Z' }],
    ['a cwd key', { v: 1, event: 'Stop', session_id: SESSION, agent_id: null, checkout: 'p', at: '2026-12-14T00:00:00Z', cwd: '/x' }],
    ['a path key', { v: 1, event: 'Stop', session_id: SESSION, agent_id: null, checkout: 'p', at: '2026-12-14T00:00:00Z', path: '/x' }],
    ['a bad session id', { v: 1, event: 'Stop', session_id: '../x', agent_id: null, checkout: 'p', at: '2026-12-14T00:00:00Z' }],
    ['a bad agent id', { v: 1, event: 'SubagentStop', session_id: SESSION, agent_id: '../x', checkout: 'p', at: '2026-12-14T00:00:00Z' }],
  ])('drops an item with %s, logs the code and captures nothing', async (_label, body) => {
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
    const name = queueNames(p)[0] ?? '';
    writeFileSync(join(p.root, archivePath(NAMES.queueDir), name), `${JSON.stringify(body)}\n`, { mode: 0o600 });
    const report = await runWorkerOk(p);
    expect(report.invalid).toBe(1);
    expect(errorCodes(p)).toEqual(['BAD_INPUT']);
    expect(queueNames(p)).toEqual([]);
    expect(existsSync(join(p.root, archivePath(NAMES.sessionsDir)))).toBe(false);
  });

  it('drops a name in the queue that is not an item name', async () => {
    queue(p, 'Stop', SESSION);
    writeFileSync(join(p.root, archivePath(NAMES.queueDir), 'junk.txt'), '', { mode: 0o600 });
    await runWorkerOk(p);
    expect(queueNames(p)).toEqual([]);
  });
});

describe('the worker refuses to start', () => {
  const sessionsExist = () => existsSync(join(p.root, archivePath(NAMES.sessionsDir)));

  beforeEach(() => {
    writeSession(p.root, SESSION, turn(p.root, 1));
    queue(p, 'Stop', SESSION);
  });

  const untouched = () => {
    expect(existsSync(pidFile())).toBe(false);
    expect(sessionsExist()).toBe(false);
    expect(existsSync(join(p.root, archivePath(NAMES.state)))).toBe(false);
    expect(queueNames(p)).toHaveLength(1);
  };

  it('gives NOT_ACTIVE and writes nothing when the root of the env differs from the root it finds', async () => {
    const other = unwrap(checkActiveProject(initializedRoot(true)));
    const result = await runWorker(p, {}, { ...workerEnv(p), [NAMES.projectRootEnv]: other.root });
    expect(result.ok ? 'ok' : result.error.code).toBe('NOT_ACTIVE');
    untouched();
    rmSync(other.root, { recursive: true });
  });

  it('gives NOT_ACTIVE when the project folder is not this tool project', async () => {
    const result = await runWorker(p, {}, { ...workerEnv(p), [NAMES.claudeProjectDirEnv]: dirname(p.root) });
    expect(result.ok).toBe(false);
    untouched();
  });

  it('writes nothing when the anchor does not match', async () => {
    writeFileSync(join(p.root, NAMES.gitDir, NAMES.anchor), '12345678-1234-4234-8234-123456789def\n');
    const result = await runWorker(p);
    expect(result.ok ? 'ok' : result.error.code).toBe('NOT_ACTIVE');
    untouched();
  });

  it('gives TRACKED_FILES and writes nothing when git tracks a file under the data folder', async () => {
    runGit(p.root, ['add', '-f', join(NAMES.dataDir, NAMES.project)]);
    const result = await runWorker(p);
    expect(result.ok ? 'ok' : result.error.code).toBe('TRACKED_FILES');
    untouched();
  });

  it('gives NOT_IGNORED and writes nothing when the ignore file is gone', async () => {
    unlinkSync(join(p.root, NAMES.dataDir, NAMES.ignoreFile));
    const result = await runWorker(p);
    expect(result.ok ? 'ok' : result.error.code).toBe('NOT_IGNORED');
    untouched();
  });

  it('gives UNTRUSTED_FILE before it creates the pid file when lock.db fails the guard', async () => {
    const lock = join(p.root, archivePath(NAMES.lock));
    writeFileSync(lock, '');
    chmodSync(lock, 0o644);
    const result = await runWorker(p);
    expect(result.ok ? 'ok' : result.error.code).toBe('UNTRUSTED_FILE');
    expect(existsSync(pidFile())).toBe(false);
    expect(sessionsExist()).toBe(false);
    expect(queueNames(p)).toHaveLength(1);
  });

  it('gives UNTRUSTED_FILE before it creates the pid file when state.json fails the guard', async () => {
    const state = join(p.root, archivePath(NAMES.state));
    writeFileSync(state, '{}');
    chmodSync(state, 0o666);
    const result = await runWorker(p);
    expect(result.ok ? 'ok' : result.error.code).toBe('UNTRUSTED_FILE');
    expect(existsSync(pidFile())).toBe(false);
    expect(sessionsExist()).toBe(false);
  });

  it('gives UNTRUSTED_FILE when the queue folder is a link', async () => {
    const queueDir = join(p.root, archivePath(NAMES.queueDir));
    const moved = join(p.root, 'moved-queue');
    mkdirSync(moved, { mode: 0o700 });
    rmSync(queueDir, { recursive: true });
    symlinkSync(moved, queueDir);
    const result = await runWorker(p);
    expect(result.ok ? 'ok' : result.error.code).toBe('UNTRUSTED_FILE');
    expect(existsSync(pidFile())).toBe(false);
    expect(sessionsExist()).toBe(false);
  });

  it('needs the recursion guard variable and a root', async () => {
    const withoutGuard = await runWorker(p, {}, { ...workerEnv(p), [NAMES.internalEnv]: undefined });
    const withoutRoot = await runWorker(p, {}, { ...workerEnv(p), [NAMES.projectRootEnv]: undefined });
    expect(withoutGuard.ok).toBe(false);
    expect(withoutRoot.ok).toBe(false);
    untouched();
  });
});

describe('redaction of the header', () => {
  it('stores no raw secret in the title, the branch or the relative folder', async () => {
    const token = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    const sub = join(p.root, token);
    mkdirSync(sub);
    writeSession(sub, SESSION, [
      userEntry(1, `please use ${token} now`, { gitBranch: `feature/${token}` }, sub),
      assistantEntry(2, [text('ok')], {}, sub),
    ]);
    queue(p, 'Stop', SESSION);
    await runWorkerOk(p);
    const dataDir = join(p.root, NAMES.dataDir);
    const files = readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(join(file.parentPath, file.name), 'utf8'), file.name).not.toContain(token);
    }
  });
});

describe('state of the worker run', () => {
  it('keeps the published cursor above every capture of earlier runs', async () => {
    writeSession(p.root, sid(1), turn(p.root, 1));
    queue(p, 'Stop', sid(1));
    await runWorkerOk(p);
    const first = unwrap(readState(p)).published;
    writeSession(p.root, sid(2), turn(p.root, 2));
    queue(p, 'Stop', sid(2));
    await runWorkerOk(p);
    expect(unwrap(readState(p)).published).toBe(first + 1);
    expect(encodeFolderName(p.root)).toMatch(/^-/);
    expect(testSourceRoot()).toContain('.claude');
  });
});

describe('the index', () => {
  const indexFile = (generation: number) => join(p.root, archivePath(`${NAMES.indexPrefix}${generation}${NAMES.databaseSuffix}`));
  const sessionsIn = (generation: number): string[] => {
    const db = new DatabaseSync(indexFile(generation), { readOnly: true });
    try {
      return (db.prepare('SELECT DISTINCT session_id FROM events ORDER BY session_id').all() as { session_id: string }[]).map(row => row.session_id);
    } finally {
      db.close();
    }
  };

  it('indexes each captured turn into the current index', async () => {
    writeSession(p.root, sid(1), turn(p.root, 1));
    queue(p, 'Stop', sid(1));
    await runWorkerOk(p);
    expect(sessionsIn(0)).toEqual([sid(1)]);
    const db = new DatabaseSync(indexFile(0), { readOnly: true });
    try {
      expect(db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?').get('answer')).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it('builds a new generation at start when a forgotten session still has rows, and removes the old file', async () => {
    writeSession(p.root, sid(1), turn(p.root, 1));
    writeSession(p.root, sid(2), turn(p.root, 2));
    queue(p, 'Stop', sid(1));
    queue(p, 'Stop', sid(2));
    await runWorkerOk(p);
    expect(sessionsIn(0)).toEqual([sid(1), sid(2)]);
    unwrap(appendFixtureTombstone(p, { n: 1, session_id: sid(1), deleted_at: '2026-12-14T00:00:00Z', reason: 'forget' }));

    await runWorkerOk(p);

    expect(unwrap(readState(p)).index_gen).toBe(1);
    expect(existsSync(indexFile(0))).toBe(false);
    expect(sessionsIn(1)).toEqual([sid(2)]);
    expect(readFileSync(indexFile(1)).includes('question 1')).toBe(false);
  });

  it('captures on when the index fails a guard', async () => {
    symlinkSync(join(p.root, NAMES.dataDir, NAMES.project), indexFile(0));
    writeSession(p.root, sid(1), turn(p.root, 1));
    queue(p, 'Stop', sid(1));
    const report = await runWorkerOk(p);
    expect(report).toMatchObject({ outcome: 'ran', done: 1 });
    expect(storedEvents(p, sid(1)).map(event => event.text)).toEqual(['question 1', 'answer 1']);
  });
});

describe('retention after a capture', () => {
  const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
  const setConfig = (text: string) => writeFileSync(join(p.root, archivePath(NAMES.config)), text, { mode: 0o600 });
  const old = (id: SessionId) => captureIndexed(p, id, [{ text: 'dusty old turn', ts: '2026-01-01T00:00:00Z' }]);

  it('expires an old session after the worker captured a turn and keeps the new one', async () => {
    setConfig('{"retention_days":30}');
    old(sid(9));
    writeSession(p.root, sid(1), turn(p.root, 1));
    queue(p, 'Stop', sid(1));
    await runWorkerOk(p, { now: () => NOW });
    expect(unwrap(readTombstones(p))).toMatchObject([{ session_id: sid(9), reason: 'retention' }]);
    expect(storedEvents(p, sid(1)).map(event => event.text)).toEqual(['question 1', 'answer 1']);
    expect(unwrap(readState(p)).last_expiry_at).toBe(new Date(NOW).toISOString());
  });

  it('runs no pass when the worker captured nothing', async () => {
    setConfig('{"retention_days":30}');
    old(sid(9));
    await runWorkerOk(p, { now: () => NOW });
    expect(unwrap(readTombstones(p))).toEqual([]);
  });

  it('captures on and logs the code when the pass fails', async () => {
    setConfig('{"retention_days":"thirty"}');
    old(sid(9));
    writeSession(p.root, sid(1), turn(p.root, 1));
    queue(p, 'Stop', sid(1));
    const report = await runWorkerOk(p, { now: () => NOW });
    expect(report).toMatchObject({ outcome: 'ran', done: 1 });
    expect(errorCodes(p)).toEqual(['IO_ERROR']);
    expect(unwrap(readTombstones(p))).toEqual([]);
  });
});
