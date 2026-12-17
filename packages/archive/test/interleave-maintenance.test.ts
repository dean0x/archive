import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import * as sqlite from 'node:sqlite';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { FeedbackEvent, ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent, fixtureSource } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { eventsFileText, storedEvents } from '../../../tests/helpers/session-capture.js';
import { forgetSessions } from '../src/forget.js';
import { archivePath } from '../src/guards.js';
import { createIndexer } from '../src/index/writer.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { redactText } from '../src/redact/engine.js';
import { rerunRedaction } from '../src/redact/rerun.js';
import type { RerunOptions } from '../src/redact/rerun.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { findHeader } from '../src/store/headers.js';
import { readState, writeState } from '../src/store/state.js';
import { readTombstones } from '../src/store/tombstones.js';
import { LOCK_WAIT_MS, writeBatch } from '../src/store/writer.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(p.root, { recursive: true });
});

/** Built from fragments, so no secret is in the source of the test. */
const SECRET = ['zq8vx2', 'lm9rt4', 'wn7kd3'].join('');
const RAW = `deploy with MY_API_KEY=${SECRET} today`;
const archiveDir = () => join(p.root, archivePath(''));
const state = () => unwrap(readState(p));
const indexFiles = () => readdirSync(archiveDir()).filter(name => name.startsWith(NAMES.indexPrefix)).sort();
const stagingFiles = () => readdirSync(archiveDir(), { recursive: true }).map(String).filter(name => name.endsWith(NAMES.stagingSuffix));
const engine: ThreadRunner = { redact: (text, cap) => Promise.resolve(redactText(text, cap)), close: () => undefined, spent: () => false };
const rerun = (options: RerunOptions = {}) => rerunRedaction(p, { makeRunner: () => engine, ...options });

/** Capture the entries from `from` up to `to` of a session, as a worker round does. Version 0 is an old rule set. */
function capture(id: SessionId, texts: readonly string[], from = 0): void {
  const base = fixtureBatch(id, from, from + texts.length, { redactionVersion: 0 });
  unwrap(writeBatch(p, {
    ...base, events: texts.map((text, i) => fixtureEvent(from + i, text)), source: fixtureSource(from + texts.length),
  }, { indexer: createIndexer() }));
}

describe('forget while a capture writes', () => {
  it('prepares again after a capture lands, forgets only the named session and indexes the capture', () => {
    capture(SESSION, ['forgetword one']);
    const steps: string[] = [];
    let landed = false;
    const report = unwrap(forgetSessions(p, [SESSION], {
      onStep: step => {
        steps.push(step);
        if (step === 'built' && !landed) {
          landed = true;
          captureIndexed(p, OTHER_SESSION, ['lateword two']);
        }
      },
    }));
    expect(report).toMatchObject({ sessions: 1, tombstoned: 1 });
    expect(steps.filter(step => step === 'built')).toHaveLength(2);
    expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
    expect(storedEvents(p, OTHER_SESSION).map(event => event.text)).toEqual(['lateword two']);
    expect(indexFiles()).toEqual([`${NAMES.indexPrefix}${state().index_gen}${NAMES.databaseSuffix}`]);
    expect(stagingFiles()).toEqual([]);
  });

  it('gives LOCK_BUSY after three builds that captures outran and forgets nothing', () => {
    capture(SESSION, ['forgetword one']);
    const before = eventsFileText(p, SESSION);
    const generation = state().index_gen;
    let builds = 0;
    const result = forgetSessions(p, [SESSION], {
      onStep: step => {
        if (step !== 'built') return;
        builds += 1;
        capture(OTHER_SESSION, [`late ${builds}`], builds - 1);
      },
    });
    expect(result).toEqual(err('LOCK_BUSY'));
    expect(builds).toBe(3);
    expect(unwrap(readTombstones(p))).toEqual([]);
    expect(eventsFileText(p, SESSION)).toBe(before);
    expect(state().index_gen).toBe(generation);
    expect(stagingFiles()).toEqual([]);
  });
});

describe('rerun while a capture writes', () => {
  it('rewrites a session again after a capture appends to it, and redacts the late event too', async () => {
    capture(SESSION, ['first', RAW]);
    let builds = 0;
    const report = unwrap(await rerun({
      onStep: step => {
        if (step !== 'built') return;
        builds += 1;
        if (builds === 1) capture(SESSION, [`late ${RAW}`], 2);
      },
    }));
    expect(report).toMatchObject({ sessions: 1 });
    const events = storedEvents(p, SESSION);
    expect(events.map(event => event.seq)).toEqual([1, 2, 3]);
    expect(events[2]?.text).toContain('[REDACTED:');
    expect(readdirSync(archiveDir(), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(SECRET))).toEqual([]);
    expect(stagingFiles()).toEqual([]);
  });

  it('gives LOCK_BUSY after three rewrites that captures outran and leaves the events file as it was', async () => {
    capture(SESSION, ['first', RAW]);
    const before = eventsFileText(p, SESSION);
    let builds = 0;
    const result = await rerun({
      onStep: step => {
        if (step !== 'built') return;
        builds += 1;
        capture(SESSION, [`late ${builds}`], 1 + builds);
      },
    });
    expect(result).toEqual(err('LOCK_BUSY'));
    expect(builds).toBe(3);
    expect(eventsFileText(p, SESSION).startsWith(before)).toBe(true);
    expect(unwrap(findHeader(p, SESSION)).redaction_floor).toBe(0);
    expect(stagingFiles()).toEqual([]);
  });
});

describe('rerun of the feedback log while a note is appended', () => {
  const line = (n: number, note: string): string => `${JSON.stringify({
    id: `fb-${n}`, ts: '2026-12-14T00:00:00Z', kind: 'item_applied', item_id: 'fixture:1', session_id: null, citation: null, note,
  } satisfies FeedbackEvent)}\n`;
  const log = () => join(archiveDir(), NAMES.feedback);
  /** A note that lands as the feedback writer lands it: the generation goes up, then the line is appended. */
  const append = (n: number, note: string): void => {
    unwrap(withLock(p, 0, 2_000, () => {
      const current = readState(p);
      if (!current.ok) return current;
      const raised = writeState(p, { ...current.value, gen_feedback: current.value.gen_feedback + 1 });
      if (raised.ok) appendFileSync(log(), line(n, note));
      return raised;
    }));
  };
  const notes = () => readFileSync(log(), 'utf8').trimEnd().split('\n').map(text => (JSON.parse(text) as FeedbackEvent).note);

  beforeEach(() => {
    unwrap(withLock(p, 0, 2_000, () => ok(appendFileSync(log(), line(1, RAW), { mode: 0o600 }))));
  });

  it('prepares again and keeps the note that landed after the sample', async () => {
    let landed = false;
    unwrap(await rerun({
      onStep: step => {
        if (step !== 'built' || landed) return;
        landed = true;
        append(2, `late ${RAW}`);
      },
    }));
    expect(notes()).toHaveLength(2);
    expect(notes().every(note => note.includes('[REDACTED:'))).toBe(true);
    expect(state().strings_redaction_floor).toBeGreaterThan(0);
  });

  it('gives LOCK_BUSY after three builds that notes outran, with the log and the strings floor as they were', async () => {
    const before = readFileSync(log(), 'utf8');
    let builds = 0;
    const result = await rerun({
      onStep: step => {
        if (step !== 'built') return;
        builds += 1;
        append(1 + builds, `late ${builds}`);
      },
    });
    expect(result).toEqual(err('LOCK_BUSY'));
    expect(builds).toBe(3);
    expect(readFileSync(log(), 'utf8').startsWith(before)).toBe(true);
    expect(state().strings_redaction_floor).toBe(0);
    expect(stagingFiles()).toEqual([]);
    expect(existsSync(log())).toBe(true);
  });
});

describe('lock waits', () => {
  // Each BEGIN EXCLUSIVE is one lock wait. Record the busy timeout of the connection that runs it.
  // The constructor binding of node:sqlite cannot be replaced, so the spy sits on the shared prototype.
  function recordExclusiveWaits(): unknown[] {
    const waits: unknown[] = [];
    const exec = sqlite.DatabaseSync.prototype.exec;
    vi.spyOn(sqlite.DatabaseSync.prototype, 'exec').mockImplementation(function (this: InstanceType<typeof sqlite.DatabaseSync>, sql: string) {
      if (sql === 'BEGIN EXCLUSIVE') waits.push(this.prepare('PRAGMA busy_timeout').get()?.timeout);
      return exec.call(this, sql);
    });
    return waits;
  }

  it('holds maint.db with no wait and waits at most two seconds on the main lock, in a forget', () => {
    capture(SESSION, ['forgetword one']);
    const waits = recordExclusiveWaits();
    unwrap(forgetSessions(p, [SESSION]));
    expect(waits[0]).toBe(0);
    expect(waits.length).toBeGreaterThan(1);
    expect(waits.slice(1).every(wait => wait === LOCK_WAIT_MS)).toBe(true);
  });

  it('holds maint.db with no wait and waits at most two seconds on the main lock, in a rerun', async () => {
    capture(SESSION, ['first', RAW]);
    const waits = recordExclusiveWaits();
    unwrap(await rerun());
    expect(waits[0]).toBe(0);
    expect(waits.length).toBeGreaterThan(1);
    expect(waits.slice(1).every(wait => wait === LOCK_WAIT_MS)).toBe(true);
  });
});
