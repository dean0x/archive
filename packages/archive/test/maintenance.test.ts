import fs, { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err, ok } from '@internal/contract';
import type { FeedbackInput, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { BARRIER_CHILD_KILL_MS, makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { captureSession, storedEvents } from '../../../tests/helpers/session-capture.js';
import { spawnReadyChild } from '../../../tests/helpers/spawn.js';
import { summaryEntry, userEntry } from '../../../tests/helpers/transcript.js';
import { queue, queueNames, runWorker, runWorkerOk, turn, workerEnv, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { writeConsentMark } from '../src/capture/consent.js';
import { MAINTENANCE_HOLD_MS } from '../src/deadline.js';
import { forgetSessions } from '../src/forget.js';
import { archivePath } from '../src/guards.js';
import { lockState } from '../src/lock.js';
import { forget, reindex, rerunRedaction } from '../src/maintenance.js';
import { checkActiveProject } from '../src/project.js';
import { redactText } from '../src/redact/engine.js';
import { rerunRedaction as rerunSessions } from '../src/redact/rerun.js';
import { REDACTION_DROP, createRedactionRunner } from '../src/redact/runner.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { findHeader, writeHeader } from '../src/store/headers.js';
import { repairAtStart } from '../src/store/repair.js';
import { MAX_BATCH_EVENTS } from '../src/store/writer.js';
import { readState } from '../src/store/state.js';
import { createFeedbackWriter } from '../src/store/feedback.js';
import { FEEDBACK_PATH } from '../src/store/paths.js';
import { appendTombstone, readTombstones } from '../src/store/tombstones.js';

// The children run the built package: run `npm run build` first.
const interleaveChild = fileURLToPath(new URL('../../../tests/helpers/interleave-child.ts', import.meta.url));
const redactionWorker = new URL('../dist/redact/worker-entry.js', import.meta.url);
const NODE = ['--disable-warning=ExperimentalWarning'];

let p: ProjectRef;
const barriers: string[] = [];
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => {
  rmSync(p.root, { recursive: true });
  for (const dir of barriers.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const state = () => unwrap(readState(p));
const engine: ThreadRunner = { redact: (text, cap) => Promise.resolve(redactText(text, cap)), close: () => undefined, spent: () => false };
const dropping: ThreadRunner = { redact: () => Promise.resolve(ok(REDACTION_DROP)), close: () => undefined, spent: () => false };
const hits = (word: string): number => {
  const file = join(p.root, archivePath(`${NAMES.indexPrefix}${state().index_gen}${NAMES.databaseSuffix}`));
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?').get(word) as { n: number }).n;
  } finally {
    db.close();
  }
};

describe('reindex', () => {
  it('builds the next generation from the record, drops a tombstoned session and keeps the cursor', () => {
    captureIndexed(p, SESSION, [{ text: 'keepword one' }]);
    captureIndexed(p, OTHER_SESSION, [{ text: 'goneword two' }]);
    unwrap(appendTombstone(p, { sessionId: OTHER_SESSION, reason: 'forget', deletedAt: '2026-12-14T00:00:00Z' }));
    const before = state();
    expect(unwrap(reindex(p))).toEqual({ generation: before.index_gen + 1 });
    expect(state().index_gen).toBe(before.index_gen + 1);
    expect(state().published).toBe(before.published);
    expect(hits('keepword')).toBe(1);
    expect(hits('goneword')).toBe(0);
  });

  it('publishes the new generation but reports UNTRUSTED_FILE when an old generation fails its guard and stays', () => {
    captureIndexed(p, SESSION, [{ text: 'keepword one' }]);
    const old = join(p.root, archivePath(`${NAMES.indexPrefix}0${NAMES.databaseSuffix}`));
    chmodSync(old, 0o644);
    expect(reindex(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(state().index_gen).toBe(1);
    expect(hits('keepword')).toBe(1);
    expect(existsSync(old)).toBe(true);
  });
});

describe('forget', () => {
  it('forgets a session and reports it', () => {
    captureIndexed(p, SESSION, [{ text: 'forgetword one' }]);
    expect(unwrap(forget(p, [SESSION]))).toMatchObject({ sessions: 1, tombstoned: 1 });
    expect(hits('forgetword')).toBe(0);
  });

  it('refuses a list that is not a list of session ids', () => {
    expect(forget(p, 'not a list')).toEqual(err('BAD_INPUT'));
    expect(forget(p, [])).toEqual(err('BAD_INPUT'));
    expect(forget(p, ['../x'])).toEqual(err('BAD_INPUT'));
  });
});

describe('rerun with the sources that an environment names', () => {
  const env = (): NodeJS.ProcessEnv => ({ HOME: homedir() });
  const secret = ['zq8vx2', 'lm9rt4', 'wn7kd3'].join('');

  async function capturedWithDrops(): Promise<void> {
    unwrap(repairAtStart(p));
    const path = writeSession(p.root, SESSION, [userEntry(1, `please run the check\nMY_API_KEY=${secret}`, {}, p.root)]);
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }], runner: dropping });
    // An older rule set stored this session, so the pass has work for it.
    const header = unwrap(findHeader(p, SESSION));
    unwrap(writeHeader(p, { ...header, redaction: { rules: 'fixture', version: 0 }, redaction_floor: 0 }));
  }

  it('restores the redacted text from the source of the session', async () => {
    await capturedWithDrops();
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
    expect(unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }))).toMatchObject({ sessions: 1 });
    const [event] = storedEvents(p, SESSION);
    expect(event?.text).toContain('please run the check');
    expect(event?.text).not.toContain(secret);
  });

  it('uses stored text if the project became managed after the command resolved it', async () => {
    await capturedWithDrops();
    const bytes = projectBytes().replace(/\}$/u, ',"managed":true}');
    writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), bytes, { mode: 0o600 });
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }));
    expect(report.sourceMode).toBe('stored');
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
  });

  it('redacts the stored text when the environment names no Claude Code folder', async () => {
    await capturedWithDrops();
    expect(unwrap(await rerunRedaction(p, {}, { makeRunner: () => engine }))).toMatchObject({ sessions: 1 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
  });

  it('refuses an environment that is not an object with string values', async () => {
    for (const bad of [null, undefined, 'HOME=/x', 5, { HOME: 5 }, { [NAMES.claudeConfigDirEnv]: {} }]) {
      expect(await rerunRedaction(p, bad, { makeRunner: () => engine }), String(bad)).toEqual(err('BAD_INPUT'));
    }
    expect(existsSync(join(p.root, archivePath(NAMES.state)))).toBe(false);
  });
});

describe('rerun in managed mode', () => {
  const consentId = 'a'.repeat(32);
  const at = '2026-12-14T00:00:00.000Z';
  const consentPath = () => join(p.root, 'fixture-consent.json');
  const env = () => ({ ...workerEnv(p), [NAMES.consentFileEnv]: consentPath() });
  const consent = (state: string, time = at) => writeFileSync(consentPath(), JSON.stringify({
    v: 1, all: true, bundle: '1.0.0', projects: { [join(p.root, NAMES.gitDir)]: { state, id: consentId, at: time } },
  }), { mode: 0o600 });

  beforeEach(() => {
    rmSync(p.root, { recursive: true });
    const root = initializedRoot(true);
    const bytes = projectBytes().replace(/\}$/u, ',"managed":true}');
    writeFileSync(join(root, NAMES.dataDir, NAMES.project), bytes, { mode: 0o600 });
    p = unwrap(checkActiveProject(root));
    consent('on');
  });

  async function store(id = SESSION, runner = engine, entries = [userEntry(1, `source text for ${id}`, {}, p.root)]) {
    expect(await writeConsentMark(p, id, consentId)).toBe(true);
    const path = writeSession(p.root, id, [...entries, summaryEntry('untimed')]);
    queue(p, 'Stop', id);
    expect(unwrap(await runWorker(p, { runner }, env()))).toMatchObject({ done: 1, skippedSummaries: 1 });
    const header = unwrap(findHeader(p, id));
    unwrap(writeHeader(p, { ...header, redaction: { rules: 'fixture', version: 0 }, redaction_floor: 0 }));
    return path;
  }

  it('keeps stored text and event count when an older transcript has the same session id', async () => {
    await store();
    const before = storedEvents(p, SESSION).map(event => event.text);
    writeSession(p.root, SESSION, [userEntry(99, 'other text', { timestamp: '2026-12-13T00:00:00Z' }, p.root)]);
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }));
    expect(report).toMatchObject({ sessions: 1 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(before);
  });

  it('keeps stored text when an entry has the same id but another time', async () => {
    await store();
    const before = storedEvents(p, SESSION).map(event => event.text);
    writeSession(p.root, SESSION, [userEntry(1, 'other text', { timestamp: '2026-12-13T00:00:00Z' }, p.root)]);
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }));
    expect(report).toMatchObject({ sessions: 1, sourceMode: 'source' });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(before);
  });

  it('uses only stored text when consent ends before the last part of a transcript is read', async () => {
    const count = MAX_BATCH_EVENTS + 1;
    await store(SESSION, dropping, Array.from({ length: count }, (_, i) => userEntry(i + 1, `part ${i + 1}`, {}, p.root)));
    const redact: ThreadRunner['redact'] = (text, cap) => {
      if (text.startsWith('part ')) consent('off');
      return engine.redact(text, cap);
    };
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => ({ ...engine, redact }) }));
    expect(report).toMatchObject({ sessions: 1, sourceMode: 'stored' });
    const events = storedEvents(p, SESSION);
    // The helper reads one page of the events.
    expect(events).toHaveLength(MAX_BATCH_EVENTS);
    expect(events.every(event => event.text === REDACTION_DROP.text)).toBe(true);
  });

  it('uses stored text if consent ends before the first replay read', async () => {
    await store(SESSION, dropping);
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => {
      consent('off');
      return engine;
    } }));
    expect(report.sourceMode).toBe('stored');
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
  });

  it('uses the source with consent on and does not add a skipped summary', async () => {
    await store(SESSION, dropping);
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }));
    expect(report).toMatchObject({ sessions: 1, sourceMode: 'source' });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([`source text for ${SESSION}`]);
  });

  it.each(['off', 'invalid', 'future', 'no entry', 'unreadable', 'no variable', 'null byte'] as const)('uses only stored text with %s', async mode => {
    const path = await store(SESSION, dropping);
    const rerunEnv = env();
    if (mode === 'off') consent('off');
    if (mode === 'invalid') consent('unknown');
    if (mode === 'future') consent('on', '9999-01-01T00:00:00.000Z');
    if (mode === 'no entry') writeFileSync(consentPath(), '{"v":1,"all":true,"bundle":"1.0.0","projects":{}}');
    if (mode === 'unreadable') chmodSync(consentPath(), 0o644);
    if (mode === 'no variable') delete (rerunEnv as NodeJS.ProcessEnv)[NAMES.consentFileEnv];
    if (mode === 'null byte') rerunEnv[NAMES.consentFileEnv] += '\0';
    const opened = vi.spyOn(fs, 'openSync');
    syncBuiltinESMExports();
    try {
      const redacted = vi.fn(engine.redact);
      const report = unwrap(await rerunRedaction(p, rerunEnv, { makeRunner: () => ({ ...engine, redact: redacted }) }));
      expect(report).toMatchObject({ sessions: 1, sourceMode: 'stored' });
      expect(opened.mock.calls.some(([file]) => file === path)).toBe(false);
      expect(redacted).toHaveBeenCalledWith(REDACTION_DROP.text, expect.any(Number));
      expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
    } finally {
      opened.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('uses only stored text for later sessions after consent ends', async () => {
    await store(SESSION, dropping);
    await store(OTHER_SESSION, dropping);
    const seen: string[] = [];
    const redact: ThreadRunner['redact'] = (text, cap) => {
      if (text.startsWith('source text for ')) {
        seen.push(text);
        consent('off');
      }
      return engine.redact(text, cap);
    };
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => ({ ...engine, redact }) }));
    expect(report).toMatchObject({ sessions: 2, sourceMode: 'stored' });
    expect(seen).toHaveLength(1);
    const texts = [SESSION, OTHER_SESSION].flatMap(id => storedEvents(p, id).map(event => event.text));
    expect(texts).toEqual(expect.arrayContaining([seen[0], REDACTION_DROP.text]));
  });
});

describe('maintenance beside capture and appendFeedback', () => {
  const input: FeedbackInput = { kind: 'item_applied', item_id: 'fixture:1', session_id: null, citation: null, note: 'ok' };
  const feedbackIds = (): string[] => readFileSync(join(p.root, FEEDBACK_PATH), 'utf8').trimEnd().split('\n')
    .map(line => (JSON.parse(line) as { id: string }).id);

  it('turns both away with LOCK_BUSY during its hold, keeps the queued item and the feedback log, and takes both after the release', async () => {
    captureIndexed(p, SESSION, ['forgetword one']);
    const append = createFeedbackWriter(() => createRedactionRunner(redactionWorker));
    expect(await append(p, input)).toEqual(ok({ id: 'fb-1' }));
    writeSession(p.root, OTHER_SESSION, turn(p.root, 1));
    queue(p, 'Stop', OTHER_SESSION);

    // A real forget holds maint.db and the main lock, with its record generation raised, at its first locked step.
    const dir = makeBarrier();
    barriers.push(dir);
    const holder = spawnReadyChild(
      process.execPath, [...NODE, interleaveChild, 'forget', 'tombstone', dir, SESSION], 'never printed', p.root,
      BARRIER_CHILD_KILL_MS,
    );
    await waitForReach(dir, 'tombstone');

    expect(await append(p, input)).toEqual(err('LOCK_BUSY'));
    const blocked = await runWorker(p, { waitMs: 50 });
    expect(blocked.ok ? 'ok' : blocked.error.code).toBe('LOCK_BUSY');
    // Nothing was lost or half written during the hold: one feedback line, and the item is still queued.
    expect(feedbackIds()).toEqual(['fb-1']);
    expect(queueNames(p)).toHaveLength(1);
    expect(findHeader(p, OTHER_SESSION)).toEqual(err('NOT_FOUND'));

    release(dir, 'tombstone');
    expect(await holder.exit).toBe(0);
    expect(await append(p, input)).toEqual(ok({ id: 'fb-2' }));
    await runWorkerOk(p);
    expect(feedbackIds()).toEqual(['fb-1', 'fb-2']);
    expect(storedEvents(p, OTHER_SESSION)).toHaveLength(2);
    expect(queueNames(p)).toEqual([]);
    // The forget that held the lock finished, and it did not touch the capture.
    expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
    expect(unwrap(readTombstones(p)).map(tombstone => tombstone.session_id)).toEqual([SESSION]);
  });
});

describe('the hold deadline of a maintenance run', () => {
  /** A clock that the test moves. A slow step is a step that moves it past the hold deadline. */
  function slowClock() {
    let now = 0;
    return { clock: () => now, slow: () => { now += MAINTENANCE_HOLD_MS + 1; } };
  }

  it.each([['tombstone', 0], ['delete', 1]] as const)(
    'stops a forget at the next check after a slow %s step, releases the lock, and a retry finishes the delete',
    (slowStep, tombstones) => {
      captureIndexed(p, SESSION, ['forgetword one']);
      captureIndexed(p, OTHER_SESSION, ['keepword two']);
      const { clock, slow } = slowClock();
      const steps: string[] = [];
      const stopped = forgetSessions(p, [SESSION], {
        clock, onStep: step => { steps.push(step); if (step === slowStep) slow(); },
      });

      expect(stopped).toEqual(err('LOCK_BUSY'));
      // No step ran after the slow one: the deadline is checked between steps, so only that step overran.
      expect(steps.at(-1)).toBe(slowStep);
      expect(lockState(p)).toEqual(ok('free'));
      expect(unwrap(readTombstones(p))).toHaveLength(tombstones);
      // The step after the slow one did not run, so the session files are still there and the index is the old one.
      expect(unwrap(findHeader(p, SESSION)).session_id).toBe(SESSION);
      expect(hits('keepword')).toBe(1);

      expect(unwrap(forget(p, [SESSION]))).toMatchObject({ sessions: 1 });
      expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
      expect(unwrap(readTombstones(p))).toHaveLength(1);
      expect(hits('forgetword')).toBe(0);
      expect(hits('keepword')).toBe(1);
    },
  );

  it('lets a rerun hold finish its one step after a slow step and releases the lock before the next step', async () => {
    captureIndexed(p, SESSION, ['wordone']);
    const { clock, slow } = slowClock();
    const locks: string[] = [];
    let slowed = false;
    const report = unwrap(await rerunSessions(p, {
      makeRunner: () => engine, ruleset: { rules: 'fixture', version: 9 }, clock,
      onStep: step => {
        // `lockState` takes the lock itself, so it is probed only at a step that runs outside the main lock.
        if (slowed && (step === 'sampled' || step === 'headers')) locks.push(String(unwrap(lockState(p))));
        if (step === 'events') {
          slow();
          slowed = true;
        }
      },
    }));

    expect(report).toMatchObject({ sessions: 1 });
    expect(slowed).toBe(true);
    expect(locks.length).toBeGreaterThan(0);
    expect(locks.every(state => state === 'free')).toBe(true);
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['wordone']);
  });
});
