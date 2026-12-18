import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as sqlite from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok } from '@internal/contract';
import type { FeedbackEvent, ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { BARRIER_CHILD_KILL_MS, makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import { OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent, fixtureSource } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { eventsFileText, storedEvents } from '../../../tests/helpers/session-capture.js';
import { spawnReadyChild, spawnWithStdin } from '../../../tests/helpers/spawn.js';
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

// The children run the built package: run `npm run build` first.
const interleaveChild = fileURLToPath(new URL('../../../tests/helpers/interleave-child.ts', import.meta.url));
const NODE = ['--disable-warning=ExperimentalWarning'];

let p: ProjectRef;
const barriers: string[] = [];
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(p.root, { recursive: true });
  for (const dir of barriers.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function barrier(): string {
  const dir = makeBarrier();
  barriers.push(dir);
  return dir;
}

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
    // With no contention: maint.db, the sample, and the one publish that writes the tombstone, deletes the files and swaps the index.
    expect(waits).toEqual([0, LOCK_WAIT_MS, LOCK_WAIT_MS]);
  });

  it('holds maint.db with no wait and waits at most two seconds on the main lock, in a rerun', async () => {
    capture(SESSION, ['first', RAW]);
    const waits = recordExclusiveWaits();
    unwrap(await rerun());
    // One session, no feedback log and no remote, with no contention: maint.db, then nine main lock waits.
    expect(waits).toEqual([
      0,
      LOCK_WAIT_MS, // the sample at the start of the run
      LOCK_WAIT_MS, // the sample before the events file is rewritten
      LOCK_WAIT_MS, // the publish of the rewritten events file
      LOCK_WAIT_MS, // the redacted strings of the header
      LOCK_WAIT_MS, // the sample before the index is rebuilt
      LOCK_WAIT_MS, // the publish of the new index generation
      LOCK_WAIT_MS, // the redaction floor of the header
      LOCK_WAIT_MS, // the sample before the feedback log is read; it has no log, so there is no publish
      LOCK_WAIT_MS, // the strings floor in state.json
    ]);
  });
});

/** The rows of the current index generation that match a word. */
function hits(word: string): number {
  const file = join(archiveDir(), `${NAMES.indexPrefix}${state().index_gen}${NAMES.databaseSuffix}`);
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?').get(word) as { n: number }).n;
  } finally {
    db.close();
  }
}

interface ReindexOutcome {
  readonly result: { readonly ok: boolean; readonly error?: { readonly code: string } };
  /** The busy timeout of each exclusive lock wait, in order. */
  readonly waits: readonly unknown[];
  /** Whether the released point was released when the sample wait ended. Null when the child had no barrier. */
  readonly released: boolean | null;
}

const readOutcome = (file: string): ReindexOutcome => JSON.parse(readFileSync(file, 'utf8')) as ReindexOutcome;

describe('a live search reader across a generation swap', () => {
  it('reads the generation that it opened and shows no hit of the forgotten session and no error text', async () => {
    // The two events have different sources, so neither hides the other as a fork copy.
    capture(OTHER_SESSION, ['goneword shared'], 0);
    capture(SESSION, ['keepword shared'], 1);
    const opened = state().index_gen;
    const dir = barrier();
    const resultFile = join(dir, 'result.json');
    const reader = spawnReadyChild(
      process.execPath, [...NODE, interleaveChild, 'search', dir, resultFile, 'shared'], 'never printed', p.root,
      BARRIER_CHILD_KILL_MS,
    );
    await waitForReach(dir, 'reader-read');

    // The swap: a new generation is published and the old file is unlinked while the reader holds its transaction.
    unwrap(forgetSessions(p, [OTHER_SESSION]));
    expect(state().index_gen).toBe(opened + 1);
    expect(indexFiles()).toEqual([`${NAMES.indexPrefix}${opened + 1}${NAMES.databaseSuffix}`]);

    release(dir, 'reader-read');
    expect(await reader.exit).toBe(0);
    const { result, rowsText } = JSON.parse(readFileSync(resultFile, 'utf8')) as { result: { ok: boolean; value?: string }; rowsText: string };
    // The reader sat on the old generation: its page still held the forgotten session.
    expect(rowsText).toContain('goneword');
    expect(result.ok).toBe(true);
    expect(result.value).toContain('keepword');
    expect(result.value).not.toContain('goneword');
  });
});

describe('a reindex during a redact rerun', () => {
  function reindexInChild(): ReindexOutcome {
    const resultFile = join(barrier(), 'reindex.json');
    const run = spawnWithStdin(process.execPath, [...NODE, interleaveChild, 'reindex', resultFile], { input: '', cwd: p.root });
    if (run.kind === 'harness-error') throw run.error;
    return readOutcome(resultFile);
  }

  it('gets LOCK_BUSY with no wait and changes nothing, and a retry after the rerun leaves no text from before it', async () => {
    capture(SESSION, ['first', RAW]);
    expect(hits(SECRET)).toBe(1);
    const during: { readonly outcome: ReindexOutcome; readonly generation: number; readonly files: readonly string[] }[] = [];
    const generation = state().index_gen;
    unwrap(await rerun({
      onStep: step => {
        if (step !== 'built' || during.length > 0) return;
        // The rerun holds maint.db here, before it has rewritten any event.
        during.push({ outcome: reindexInChild(), generation: state().index_gen, files: indexFiles() });
      },
    }));

    expect(during).toHaveLength(1);
    expect(during[0]?.outcome.result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    // One exclusive wait, the one on maint.db, and it had no busy timeout.
    expect(during[0]?.outcome.waits).toEqual([0]);
    expect(during[0]?.generation).toBe(generation);
    expect(during[0]?.files).toEqual([`${NAMES.indexPrefix}${generation}${NAMES.databaseSuffix}`]);

    const retry = reindexInChild();
    expect(retry.result.ok).toBe(true);
    expect(retry.waits[0]).toBe(0);
    expect(hits(SECRET)).toBe(0);
    expect(readdirSync(archiveDir(), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(SECRET))).toEqual([]);
    expect(stagingFiles()).toEqual([]);
  });
});

describe('a writer paused after its generation bump', () => {
  it('makes the maintenance sample wait, lets the writer finish, and publishes a generation that holds its capture', async () => {
    capture(SESSION, ['firstword'], 0);
    const bumped = state().gen_record;
    const opened = state().index_gen;
    const dir = barrier();
    const batchFile = join(dir, 'batch.json');
    writeFileSync(batchFile, JSON.stringify({
      ...fixtureBatch(SESSION, 1, 2, { redactionVersion: 0 }), events: [fixtureEvent(1, 'lateword')], source: fixtureSource(2),
    }));
    const writer = spawnReadyChild(
      process.execPath, [...NODE, interleaveChild, 'write', 'generation-raised', dir, batchFile], 'never printed', p.root,
      BARRIER_CHILD_KILL_MS,
    );
    await waitForReach(dir, 'generation-raised');
    // The writer holds the main lock between its generation bump and its data.
    expect(state().gen_record).toBe(bumped + 1);
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['firstword']);

    const resultFile = join(dir, 'reindex.json');
    const maintenance = spawnReadyChild(
      process.execPath, [...NODE, interleaveChild, 'reindex', resultFile, dir, 'sample', 'generation-raised'], 'never printed', p.root,
      BARRIER_CHILD_KILL_MS,
    );
    await waitForReach(dir, 'sample');
    release(dir, 'generation-raised');
    expect(await writer.exit).toBe(0);
    expect(await maintenance.exit).toBe(0);

    const outcome = readOutcome(resultFile);
    // The wait on the main lock for the sample ended only after the writer was released.
    expect(outcome.released).toBe(true);
    expect(outcome.waits[0]).toBe(0);
    expect(outcome.waits[1]).toBe(LOCK_WAIT_MS);
    // Maintenance sampled the record after the writer, so the new generation holds the capture and no stale copy.
    expect(state().index_gen).toBe(opened + 1);
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['firstword', 'lateword']);
    expect(hits('lateword')).toBe(1);
    expect(hits('firstword')).toBe(1);
    expect(indexFiles()).toEqual([`${NAMES.indexPrefix}${opened + 1}${NAMES.databaseSuffix}`]);
  }, 45_000);
});
