import { chmodSync, copyFileSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent, fixtureSource } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { archivePath } from '../src/guards.js';
import { replaceIndex } from '../src/index/generation.js';
import { createIndexer } from '../src/index/writer.js';
import { withMaintLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { expireSessions } from '../src/retention.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState } from '../src/store/state.js';
import { readTombstones } from '../src/store/tombstones.js';
import { MAX_BATCH_EVENTS, writeBatch } from '../src/store/writer.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

const THIRD = 'f7347f14-76b7-40cb-91da-193301d6afea' as SessionId;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1_000;
const archiveDir = () => join(p.root, archivePath(''));
const state = () => unwrap(readState(p));
const setConfig = (text: string) => writeFileSync(join(archiveDir(), NAMES.config), text, { mode: 0o600 });
const filesOf = (id: SessionId) => {
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, id))));
  return [paths.header, paths.events, paths.source].map(path => join(p.root, path));
};

const OLD = '2026-01-01T00:00:00Z';
const RECENT = '2026-12-10T00:00:00Z';
const aged = (words: readonly string[], ts: string) => words.map(text => ({ text, ts }));

/** An old session and a recent one, both indexed. */
function oldAndRecent(): void {
  captureIndexed(p, SESSION, aged(['zebra old one', 'zebra old two'], OLD));
  captureIndexed(p, OTHER_SESSION, aged(['giraffe new one', 'giraffe new two'], RECENT));
}

/** Capture one session in batches of at most 1,000 events. Each text holds the marker and has a length of 40-400. */
function captureLarge(id: SessionId, marker: string, count: number, ts: string): void {
  for (let from = 0; from < count; from += MAX_BATCH_EVENTS) {
    const to = Math.min(count, from + MAX_BATCH_EVENTS);
    const events = Array.from({ length: to - from }, (_, i) => {
      const n = from + i;
      return { ...fixtureEvent(n, `${marker}${n} ${'x'.repeat(40 + ((n * 37) % 360))}`), ts };
    });
    unwrap(writeBatch(p, { ...fixtureBatch(id, from, to), events, source: fixtureSource(to) }, { indexer: createIndexer() }));
  }
}

function wordsIn(word: string): string[] {
  const root = join(p.root, NAMES.dataDir);
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => readFileSync(path).includes(word));
}

function indexedWords(word: string): number {
  const db = new DatabaseSync(join(archiveDir(), `index-${state().index_gen}.db`), { readOnly: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?').get(word) as { n: number }).n;
  } finally {
    db.close();
  }
}

describe('without a limit', () => {
  it.each([['no config file', undefined], ['retention_days 0', '{"retention_days":0}'], ['an empty config', '{}']])(
    'removes nothing and writes no day mark for %s', (_name, config) => {
      oldAndRecent();
      if (config !== undefined) setConfig(config);
      expect(unwrap(expireSessions(p, { now: () => NOW }))).toEqual({ outcome: 'disabled', expired: 0 });
      expect(unwrap(readTombstones(p))).toEqual([]);
      expect(state().last_expiry_at).toBeNull();
      expect(filesOf(SESSION).every(file => existsSync(file))).toBe(true);
    },
  );
});

describe('with retention_days set', () => {
  beforeEach(() => setConfig('{"retention_days":30}'));

  it('expires a session older than the limit with a retention tombstone and keeps the recent one', () => {
    oldAndRecent();
    const doomed = filesOf(SESSION);
    const kept = filesOf(OTHER_SESSION);
    const report = unwrap(expireSessions(p, { now: () => NOW }));
    expect(report).toEqual({ outcome: 'done', expired: 1 });
    expect(unwrap(readTombstones(p))).toEqual([
      { n: 1, session_id: SESSION, deleted_at: new Date(NOW).toISOString(), reason: 'retention' },
    ]);
    expect(doomed.some(file => existsSync(file))).toBe(false);
    expect(kept.every(file => existsSync(file))).toBe(true);
    expect(state().last_expiry_at).toBe(new Date(NOW).toISOString());
  });

  it('builds a new generation: no index file holds a word of the session and the other session stays', () => {
    oldAndRecent();
    const before = state();
    unwrap(expireSessions(p, { now: () => NOW }));
    expect(state().index_gen).toBe(before.index_gen + 1);
    expect(state().published).toBe(before.published);
    expect(indexedWords('zebra')).toBe(0);
    expect(indexedWords('giraffe')).toBe(2);
    expect(wordsIn('zebra')).toEqual([]);
  });

  it('leaves the rows for the next worker start when the new generation fails, and that start removes every word', () => {
    oldAndRecent();
    // A file at the number of the next generation that fails its write guard stops the publish.
    const blocker = join(archiveDir(), `index-${state().index_gen + 1}.db`);
    copyFileSync(join(archiveDir(), `index-${state().index_gen}.db`), blocker);
    chmodSync(blocker, 0o644);
    expect(expireSessions(p, { now: () => NOW })).toEqual(err('UNTRUSTED_FILE'));
    expect(state().last_expiry_at).toBe(new Date(NOW).toISOString());
    expect(indexedWords('zebra')).toBe(2);

    rmSync(blocker);
    expect(unwrap(repairAtStart(p, { indexer: createIndexer() }))).toMatchObject({ rebuild: true });
    unwrap(replaceIndex(p));
    expect(wordsIn('zebra')).toEqual([]);
    expect(indexedWords('giraffe')).toBe(2);
  });

  it('leaves no byte of a large expired session in any file, also where its rows moved between pages', () => {
    captureLarge(SESSION, 'zqxmark', 1_500, OLD);
    captureLarge(OTHER_SESSION, 'kiwimark', 300, RECENT);
    expect(unwrap(expireSessions(p, { now: () => NOW }))).toEqual({ outcome: 'done', expired: 1 });
    expect(wordsIn('zqxmark')).toEqual([]);
    expect(wordsIn('kiwimark')).toContain(join(archiveDir(), `index-${state().index_gen}.db`));
  });

  it('runs at most once a day and then again a day later', () => {
    oldAndRecent();
    unwrap(expireSessions(p, { now: () => NOW }));
    captureIndexed(p, THIRD, aged(['hippo old'], OLD));
    expect(unwrap(expireSessions(p, { now: () => NOW + DAY - 1 }))).toEqual({ outcome: 'skipped', expired: 0 });
    expect(filesOf(THIRD).every(file => existsSync(file))).toBe(true);
    expect(unwrap(expireSessions(p, { now: () => NOW + DAY }))).toEqual({ outcome: 'done', expired: 1 });
    expect(wordsIn('hippo')).toEqual([]);
    expect(state().last_expiry_at).toBe(new Date(NOW + DAY).toISOString());
  });

  it('writes the day mark when no session is old enough', () => {
    captureIndexed(p, OTHER_SESSION, aged(['giraffe new'], RECENT));
    expect(unwrap(expireSessions(p, { now: () => NOW }))).toEqual({ outcome: 'done', expired: 0 });
    expect(state().last_expiry_at).toBe(new Date(NOW).toISOString());
    expect(unwrap(readTombstones(p))).toEqual([]);
  });

  it('keeps a session that a capture refreshed after the selection', () => {
    oldAndRecent();
    const report = unwrap(expireSessions(p, {
      now: () => NOW,
      onStep: () => {
        const batch = fixtureBatch(SESSION, 2, 3);
        unwrap(writeBatch(p, { ...batch, events: [{ ...fixtureEvent(2, 'zebra fresh'), ts: RECENT }] }, { indexer: createIndexer() }));
      },
    }));
    expect(report).toEqual({ outcome: 'done', expired: 0 });
    expect(unwrap(readTombstones(p))).toEqual([]);
    expect(filesOf(SESSION).every(file => existsSync(file))).toBe(true);
    expect(indexedWords('zebra')).toBe(3);
  });

  it('stops at the hold deadline, keeps the day mark unset and finishes in the next pass', () => {
    oldAndRecent();
    captureIndexed(p, THIRD, aged(['hippo old'], OLD));
    // The deadline starts at 0 and has not run out at the first session; it has run out at the second.
    const times = [0, 0, 20_000];
    const clock = () => times.shift() ?? 20_000;
    const first = unwrap(expireSessions(p, { now: () => NOW, clock }));
    expect(first).toEqual({ outcome: 'partial', expired: 1 });
    expect(state().last_expiry_at).toBeNull();
    expect(unwrap(readTombstones(p))).toHaveLength(1);
    expect(unwrap(expireSessions(p, { now: () => NOW }))).toEqual({ outcome: 'done', expired: 1 });
    expect(unwrap(readTombstones(p))).toHaveLength(2);
    expect(wordsIn('zebra')).toEqual([]);
    expect(wordsIn('hippo')).toEqual([]);
  });

  it('gives LOCK_BUSY and removes nothing while another maintenance run holds maint.db', () => {
    oldAndRecent();
    const result = unwrap(withMaintLock(p, () => ({ ok: true, value: expireSessions(p, { now: () => NOW }) } as const)));
    expect(result).toEqual(err('LOCK_BUSY'));
    expect(unwrap(readTombstones(p))).toEqual([]);
    expect(state().last_expiry_at).toBeNull();
  });

  it('leaves the record alone when the config does not parse', () => {
    oldAndRecent();
    setConfig('{"retention_days":"thirty"}');
    expect(expireSessions(p, { now: () => NOW })).toEqual(err('IO_ERROR'));
    expect(unwrap(readTombstones(p))).toEqual([]);
    expect(filesOf(SESSION).every(file => existsSync(file))).toBe(true);
  });

  it('leaves the record alone when the config file fails its guard', () => {
    oldAndRecent();
    const config = join(archiveDir(), NAMES.config);
    rmSync(config);
    symlinkSync(join(p.root, NAMES.dataDir, NAMES.project), config);
    expect(expireSessions(p, { now: () => NOW })).toEqual(err('UNTRUSTED_FILE'));
    expect(unwrap(readTombstones(p))).toEqual([]);
    expect(filesOf(SESSION).every(file => existsSync(file))).toBe(true);
  });

  it('expires the session but reports UNTRUSTED_FILE when an old index generation is not private and stays', () => {
    oldAndRecent();
    const doomed = filesOf(SESSION);
    // A stale generation that still holds the words of the session, and that fails its write guard. Its number is not
    // the next one, because the expiry builds the next generation.
    const stale = join(archiveDir(), `index-${state().index_gen + 9}.db`);
    copyFileSync(join(archiveDir(), `index-${state().index_gen}.db`), stale);
    chmodSync(stale, 0o644);

    expect(expireSessions(p, { now: () => NOW })).toEqual(err('UNTRUSTED_FILE'));
    expect(unwrap(readTombstones(p))).toHaveLength(1);
    expect(doomed.some(file => existsSync(file))).toBe(false);
    expect(indexedWords('zebra')).toBe(0);
    expect(existsSync(stale)).toBe(true);
    expect(wordsIn('zebra')).toEqual([stale]);
  });
});
