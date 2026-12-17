import { appendFileSync, chmodSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION, fixtureBatch } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { currentCursor, listDeletions, readEvents } from '../src/api.js';
import { MAX_FORGET_SESSIONS, forgetSessions } from '../src/forget.js';
import type { ForgetStep } from '../src/forget.js';
import { archivePath } from '../src/guards.js';
import { withMaintLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { TOMBSTONES_PATH, pathsForHeader } from '../src/store/paths.js';
import { readState } from '../src/store/state.js';
import { readTombstones } from '../src/store/tombstones.js';
import { writeBatch } from '../src/store/writer.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

const THIRD = 'f7347f14-76b7-40cb-91da-193301d6afea' as SessionId;
const archiveDir = () => join(p.root, archivePath(''));
const indexFiles = () => readdirSync(archiveDir()).filter(name => name.startsWith(NAMES.indexPrefix)).sort();
const state = () => unwrap(readState(p));
const filesOf = (id: SessionId) => {
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, id))));
  return [paths.header, paths.events, paths.source].map(path => join(p.root, path));
};

/** Every byte under the data folder, files and names, for a search for a word that must be gone. */
function wordsIn(word: string): string[] {
  const root = join(p.root, NAMES.dataDir);
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => readFileSync(path).includes(word));
}

function indexedWords(file: string, word: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?').get(word) as { n: number }).n;
  } finally {
    db.close();
  }
}

function twoSessions(): void {
  captureIndexed(p, SESSION, ['zebra secret one', 'zebra secret two']);
  captureIndexed(p, OTHER_SESSION, ['giraffe keep one', 'giraffe keep two']);
}

describe('forgetting a session', () => {
  it('appends a forget tombstone, deletes the session files and keeps the other session', () => {
    twoSessions();
    const doomed = filesOf(SESSION);
    const kept = filesOf(OTHER_SESSION);
    const report = unwrap(forgetSessions(p, [SESSION], { now: () => Date.UTC(2026, 11, 15, 10, 0, 0) }));
    expect(report).toMatchObject({ sessions: 1, tombstoned: 1 });
    expect(unwrap(readTombstones(p))).toEqual([
      { n: 1, session_id: SESSION, deleted_at: '2026-12-15T10:00:00.000Z', reason: 'forget' },
    ]);
    expect(doomed.some(file => existsSync(file))).toBe(false);
    expect(kept.every(file => existsSync(file))).toBe(true);
    expect(unwrap(listDeletions(p, {})).deletions).toEqual([
      { session_id: SESSION, deleted_at: '2026-12-15T10:00:00.000Z', reason: 'forget' },
    ]);
    expect(readEvents(p, OTHER_SESSION, {})).toMatchObject({ ok: true });
  });

  it('leaves no word of the session in any generation, journal or staging file, and only the new generation', () => {
    twoSessions();
    expect(indexedWords(join(archiveDir(), 'index-0.db'), 'zebra')).toBe(2);
    unwrap(forgetSessions(p, [SESSION]));
    expect(indexFiles()).toEqual(['index-1.db']);
    expect(state().index_gen).toBe(1);
    expect(indexedWords(join(archiveDir(), 'index-1.db'), 'zebra')).toBe(0);
    expect(indexedWords(join(archiveDir(), 'index-1.db'), 'giraffe')).toBe(2);
    expect(wordsIn('zebra')).toEqual([]);
    expect(wordsIn('giraffe').length).toBeGreaterThan(0);
  });

  it('never lowers published and keeps the cursor of the session that held the highest value', () => {
    twoSessions();
    const before = unwrap(currentCursor(p));
    expect(before).toBe(2);
    unwrap(forgetSessions(p, [OTHER_SESSION]));
    expect(unwrap(currentCursor(p))).toBe(before);
    expect(state().published).toBe(before);
  });

  it('raises the record generation once and never touches the feedback generation', () => {
    twoSessions();
    const before = state();
    unwrap(forgetSessions(p, [SESSION]));
    expect(state().gen_record).toBe(before.gen_record + 1);
    expect(state().gen_feedback).toBe(before.gen_feedback);
  });

  it('forgets several sessions in one call and counts each id once', () => {
    twoSessions();
    captureIndexed(p, THIRD, ['hippo drop']);
    const report = unwrap(forgetSessions(p, [SESSION, THIRD, SESSION]));
    expect(report).toMatchObject({ sessions: 2, tombstoned: 2 });
    expect(unwrap(readTombstones(p)).map(item => item.session_id)).toEqual([SESSION, THIRD]);
    expect(wordsIn('hippo')).toEqual([]);
    expect(wordsIn('giraffe').length).toBeGreaterThan(0);
  });

  it('runs the steps in the order of the contract and the index generation steps last', () => {
    twoSessions();
    const seen: ForgetStep[] = [];
    unwrap(forgetSessions(p, [SESSION], { onStep: step => seen.push(step) }));
    expect(seen).toEqual(['sampled', 'built', 'tombstone', 'delete', 'rename', 'state', 'unlink']);
  });

  it('keeps the tombstone on disk when the files are deleted, before the index generation is published', () => {
    twoSessions();
    const doomed = filesOf(SESSION);
    const seen: { step: ForgetStep; tombstones: number; files: boolean; gen: number }[] = [];
    unwrap(forgetSessions(p, [SESSION], {
      onStep: step => seen.push({
        step, tombstones: unwrap(readTombstones(p)).length, files: doomed.some(file => existsSync(file)), gen: state().index_gen,
      }),
    }));
    expect(seen.find(item => item.step === 'delete')).toMatchObject({ tombstones: 1, files: true, gen: 0 });
    expect(seen.find(item => item.step === 'rename')).toMatchObject({ tombstones: 1, files: false, gen: 0 });
    expect(seen.find(item => item.step === 'unlink')).toMatchObject({ tombstones: 1, files: false, gen: 1 });
  });

  it('gives a tombstone to a session that has no record, so a later capture of it writes nothing', () => {
    twoSessions();
    expect(unwrap(forgetSessions(p, [THIRD]))).toMatchObject({ sessions: 1, tombstoned: 1 });
    const written = unwrap(writeBatch(p, fixtureBatch(THIRD, 0, 2)));
    expect(written.outcome).toBe('tombstoned');
    expect(readdirSync(join(archiveDir(), NAMES.sessionsDir), { recursive: true }).join('')).not.toContain(THIRD);
  });
});

describe('a retry after a crash', () => {
  it.each(['tombstone', 'delete', 'rename', 'state', 'unlink'] as const)(
    'finishes the delete when the first run stopped before %s', step => {
      twoSessions();
      const published = state().published;
      const first = forgetSessions(p, [SESSION], { onStep: seen => { if (seen === step) throw new Error('fixture crash'); } });
      expect(first).toEqual(err('INTERNAL'));

      const second = unwrap(forgetSessions(p, [SESSION]));
      expect(second.tombstoned).toBe(step === 'tombstone' ? 1 : 0);
      expect(unwrap(readTombstones(p))).toHaveLength(1);
      expect(wordsIn('zebra')).toEqual([]);
      expect(wordsIn('giraffe').length).toBeGreaterThan(0);
      expect(indexFiles()).toEqual([`index-${state().index_gen}.db`]);
      expect(state().published).toBe(published);
    },
  );

  it('runs the delete steps again for a session that already has a tombstone and appends nothing', () => {
    twoSessions();
    const [, events] = filesOf(SESSION) as [string, string, string];
    unwrap(forgetSessions(p, [SESSION]));
    // A file of the forgotten session came back, for example from a restored backup.
    writeFileSync(events, 'zebra again\n', { mode: 0o600 });
    const again = unwrap(forgetSessions(p, [SESSION]));
    expect(again).toMatchObject({ sessions: 1, tombstoned: 0 });
    expect(existsSync(events)).toBe(false);
    expect(unwrap(readTombstones(p))).toHaveLength(1);
  });

  it('cuts a partial last line of the tombstone log before it appends the next tombstone', () => {
    twoSessions();
    unwrap(forgetSessions(p, [SESSION]));
    const log = join(p.root, TOMBSTONES_PATH);
    appendFileSync(log, '{"n":2,"sess');
    expect(unwrap(readTombstones(p))).toHaveLength(1);

    unwrap(forgetSessions(p, [OTHER_SESSION]));
    expect(unwrap(readTombstones(p)).map(item => [item.n, item.session_id])).toEqual([[1, SESSION], [2, OTHER_SESSION]]);
    expect(readFileSync(log, 'utf8').trimEnd().split('\n')).toHaveLength(2);
  });

  it('removes the leftover temp files of the session', () => {
    twoSessions();
    const [header, events] = filesOf(SESSION) as [string, string, string];
    const leftovers = [`${header}.123.abcdef.tmp`, `${events}.123.abcdef.tmp`];
    for (const file of leftovers) writeFileSync(file, 'zebra rewrite', { mode: 0o600 });
    unwrap(forgetSessions(p, [SESSION]));
    expect(leftovers.some(file => existsSync(file))).toBe(false);
    expect(wordsIn('zebra')).toEqual([]);
  });

  it('removes a stale generation and a staging file of an earlier run', () => {
    twoSessions();
    writeFileSync(join(archiveDir(), 'index-7.db'), 'zebra', { mode: 0o600 });
    writeFileSync(join(archiveDir(), 'index-1.123.abcdef.tmp'), 'zebra', { mode: 0o600 });
    unwrap(forgetSessions(p, [SESSION]));
    expect(indexFiles()).toEqual(['index-1.db']);
    expect(wordsIn('zebra')).toEqual([]);
  });
});

describe('what a forget refuses', () => {
  it.each([
    ['no list', 'f7347f14-76b7-40cb-91da-193301d6afe9'],
    ['an empty list', []],
    ['a bad id', ['not-a-session']],
    ['an upper case id', [SESSION.toUpperCase()]],
    ['a number', [42]],
  ])('returns BAD_INPUT for %s and writes nothing', (_name, input) => {
    twoSessions();
    expect(forgetSessions(p, input)).toEqual(err('BAD_INPUT'));
    expect(unwrap(readTombstones(p))).toEqual([]);
    expect(indexFiles()).toEqual(['index-0.db']);
  });

  it('returns INPUT_TOO_LARGE for a list over the bound', () => {
    twoSessions();
    const ids = Array.from({ length: MAX_FORGET_SESSIONS + 1 }, (_, i) => `f7347f14-76b7-40cb-91da-${String(i).padStart(12, '0')}`);
    expect(forgetSessions(p, ids)).toEqual(err('INPUT_TOO_LARGE'));
    expect(unwrap(readTombstones(p))).toEqual([]);
  });

  it('gives LOCK_BUSY and writes nothing while another maintenance run holds maint.db', () => {
    twoSessions();
    const result = unwrap(withMaintLock(p, () => ({ ok: true, value: forgetSessions(p, [SESSION]) } as const)));
    expect(result).toEqual(err('LOCK_BUSY'));
    expect(unwrap(readTombstones(p))).toEqual([]);
    expect(filesOf(SESSION).every(file => existsSync(file))).toBe(true);
  });

  it('hides the session but reports UNTRUSTED_FILE when a session file fails its guard', () => {
    twoSessions();
    const [, events] = filesOf(SESSION) as [string, string, string];
    const target = join(p.root, NAMES.dataDir, NAMES.project);
    rmSync(events);
    symlinkSync(target, events);
    expect(forgetSessions(p, [SESSION])).toEqual(err('UNTRUSTED_FILE'));
    expect(unwrap(readTombstones(p))).toHaveLength(1);
    expect(readFileSync(target, 'utf8')).toContain('project_id');
  });

  it('refuses a tombstone log that is a link: no session file goes, the record generation stays, the link target stays', () => {
    twoSessions();
    const log = join(p.root, TOMBSTONES_PATH);
    const target = join(p.root, NAMES.dataDir, NAMES.project);
    const targetBytes = readFileSync(target, 'utf8');
    const before = state();
    const seen: ForgetStep[] = [];
    symlinkSync(target, log);
    expect(forgetSessions(p, [SESSION], { onStep: step => seen.push(step) })).toEqual(err('UNTRUSTED_FILE'));
    expect(seen).not.toContain('tombstone');
    expect(filesOf(SESSION).every(file => existsSync(file))).toBe(true);
    expect(state().gen_record).toBe(before.gen_record);
    expect(state().index_gen).toBe(before.index_gen);
    expect(indexFiles()).toEqual(['index-0.db']);
    expect(readFileSync(target, 'utf8')).toBe(targetBytes);
  });

  it.each([
    ['is not private', (old: string) => chmodSync(old, 0o644)],
    ['is a link', (old: string) => { renameSync(old, `${old}.copy`); symlinkSync(`${old}.copy`, old); }],
  ])('hides the session but reports UNTRUSTED_FILE when an old index generation %s and stays', (_name, spoil) => {
    twoSessions();
    const old = join(archiveDir(), 'index-0.db');
    spoil(old);
    expect(forgetSessions(p, [SESSION])).toEqual(err('UNTRUSTED_FILE'));
    expect(unwrap(readTombstones(p))).toHaveLength(1);
    expect(state().index_gen).toBe(1);
    expect(existsSync(old)).toBe(true);
    expect(indexedWords(join(archiveDir(), 'index-1.db'), 'zebra')).toBe(0);
  });

  it('finishes the cleanup of the old index generation when a retry finds its file private again', () => {
    twoSessions();
    const old = join(archiveDir(), 'index-0.db');
    chmodSync(old, 0o644);
    expect(forgetSessions(p, [SESSION])).toEqual(err('UNTRUSTED_FILE'));
    expect(wordsIn('zebra')).toEqual([old]);

    chmodSync(old, 0o600);
    expect(unwrap(forgetSessions(p, [SESSION]))).toMatchObject({ sessions: 1, tombstoned: 0 });
    expect(indexFiles()).toEqual(['index-2.db']);
    expect(wordsIn('zebra')).toEqual([]);
    expect(unwrap(readTombstones(p))).toHaveLength(1);
  });
});
