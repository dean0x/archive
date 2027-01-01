import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HINT_WINDOW_MS, INDEX_FILE, INDEX_MAX_BYTES, MARKER_FILE, encodeHint, encodeIndexFile, encodeMarker, isHookFileName,
  isTransientName, parseHint, parseIndexFile, parseMarker,
} from '../src/core/hook-files.js';
import { CONTEXT_FRAME, MAX_CONTEXT_CHARS } from '../src/core/render.js';
import { HINT_FILE } from '../src/core/hook-files.js';
import { readGuarded, removeGuarded, writeGuarded } from '../src/shell/guarded-file.js';
import type { FileDeps } from '../src/shell/guarded-file.js';
import { refreshIndexFile, removeIndexFile } from '../src/shell/index-file.js';
import type { IndexFileDeps } from '../src/shell/index-file.js';
import { archive } from '../src/shell/ports.js';
import { claimStart, forgetPending, readHint, removeMarker, writeMarker } from '../src/shell/spawn-hint.js';
import { PROJECT_ID } from '../../../tests/helpers/archive-project.js';
import { closeAll, commitItems, good, itemId, openFixtureStore, put, rawDb, sessionId, T0 } from './fixtures/curation-store.js';
import type { StoreEnv } from './fixtures/curation-store.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import { hookFs } from './fixtures/fs-spy.js';
import type { Store } from '../src/shell/db.js';

useHomeTrap();

const limit = { remainingMs: () => 2_000 };
const opened: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  closeAll(opened);
});

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Another writer replaces the index file with a new file, at the exact step that the test names. */
function replaceIndexBehindTheWriter(env: StoreEnv): void {
  writeFileSync(`${pathIn(env, INDEX_FILE)}.other`, 'other', { mode: 0o600 });
  renameSync(`${pathIn(env, INDEX_FILE)}.other`, pathIn(env, INDEX_FILE));
}

/** Run the swap when the writer creates its temporary file: after it read the file, before it replaces it. */
function swapWhenTemporaryFileIsMade(env: StoreEnv, limitSwaps: number): { readonly swaps: () => number } {
  let swaps = 0;
  hookFs('openSync', args => {
    if (swaps < limitSwaps && String(args[0]).endsWith('.tmp')) {
      swaps += 1;
      replaceIndexBehindTheWriter(env);
    }
  });
  return { swaps: () => swaps };
}

function setup(): StoreEnv {
  return openFixtureStore(createTestProject(), opened);
}

function depsOf(over: Partial<IndexFileDeps> = {}): IndexFileDeps {
  return { archive, ...over };
}

const pathIn = (env: StoreEnv, name: string): string => join(env.curationDir, name);
const folderNames = (env: StoreEnv): readonly string[] => readdirSync(env.curationDir).filter(name => name !== 'curation.db').sort();
const modeOf = (path: string): number => lstatSync(path).mode & 0o777;

/** An archive port whose guard refuses the paths that match, and passes every other path to the real guard. */
function refusing(match: (rel: string) => boolean): IndexFileDeps['archive'] {
  return {
    scanSecrets: archive.scanSecrets,
    guardPath: (p, rel, mode): Result<void> => (match(rel) ? err('UNTRUSTED_FILE') : archive.guardPath(p, rel, mode)),
  };
}

const TEXT = `${CONTEXT_FRAME}lesson: Line one`;

function indexJson(over: Record<string, unknown> = {}): Uint8Array {
  return encode(JSON.stringify({ v: 1, project: PROJECT_ID, generation: 1, revision: 4, text: TEXT, ...over }));
}

// The version, line-count and type checks of the 0.3.1 reader.
function oldReaderTakes(v: number, lines: readonly string[]): boolean {
  return v === 2 && lines.length <= 30 && lines.every(line => /^(?:decision|pitfall|lesson): /u.test(line));
}

const details = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: itemId(`note-${i}`), title: '𐐀'.repeat(80), body: '𐐀'.repeat(1_000), why: '𐐀'.repeat(300),
}));

const withLines = (lines: readonly string[]): string => `${CONTEXT_FRAME}${lines.join('\n')}`;

describe('the file formats of the hook path', () => {
  it('reads a version 2 file, but does not take a wish or line 31 in that version', () => {
    const lines = Array.from({ length: 30 }, () => 'lesson: Line one');
    expect(parseIndexFile(indexJson({ v: 2, items: details(30), text: withLines(lines) }))).toMatchObject({ ok: true, value: { v: 2 } });
    for (const bad of [['wish: A lasting choice'], [...lines, 'lesson: Line 31']]) {
      expect(parseIndexFile(indexJson({ v: 2, items: details(bad.length), text: withLines(bad) })).ok).toBe(false);
    }
  });

  it.each([
    ['a wish', ['wish: A lasting choice']],
    ['line 31', Array.from({ length: 31 }, () => 'lesson: Line one')],
  ] as const)('writes a version 3 index with %s that version 0.3.1 refuses', (_name, lines) => {
    const bytes = good(encodeIndexFile({ project: PROJECT_ID as never, generation: 1, revision: 1,
      text: withLines(lines), items: details(lines.length) }));
    const file = good(parseIndexFile(bytes));

    expect(file.v).toBe(3);
    expect(oldReaderTakes(file.v, lines)).toBe(false);
    expect(oldReaderTakes(2, lines)).toBe(false);
  });

  it('fits forty widest notes inside 256 KiB but not 192 KiB', () => {
    const lines = ['wish', 'decision', 'pitfall', 'lesson'].flatMap(type =>
      Array.from({ length: 10 }, () => `${type}: ${'𐐀'.repeat(110)}`));
    const bytes = good(encodeIndexFile({ project: PROJECT_ID as never, generation: 1, revision: 1,
      text: withLines(lines), items: details(40) }));

    expect(bytes.length).toBeGreaterThan(192 * 1024);
    expect(bytes.length).toBeLessThanOrEqual(256 * 1024);
    expect(good(parseIndexFile(bytes))).toMatchObject({ v: 3 });
  });
  // TP-33
  it('encodes an index file that parses back to the same project, generation, revision and text', () => {
    const items = [{ id: itemId('line'), title: 'Line title', body: 'Line body', why: 'Line reason' }];
    const base = { project: PROJECT_ID as never, generation: 2, revision: 9, text: TEXT };
    const bytes = good(encodeIndexFile({ ...base, items }));
    expect(good(parseIndexFile(bytes))).toEqual({ ...base, v: 3, items: [{ ...items[0], type: 'lesson', line: 'Line one' }] });
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({ ...base, v: 3, items });
  });

  // TP-37
  it.each([
    ['another format version', indexJson({ v: 4 })],
    ['a missing key', encode(JSON.stringify({ v: 1, project: PROJECT_ID, generation: 1, text: TEXT }))],
    ['an extra key', indexJson({ extra: 1 })],
    ['a project that is not an id', indexJson({ project: 'not-an-id' })],
    ['a negative generation', indexJson({ generation: -1 })],
    ['a fractional revision', indexJson({ revision: 1.5 })],
    ['a revision as text', indexJson({ revision: '4' })],
    ['an empty text', indexJson({ text: '' })],
    ['a text with no frame', indexJson({ text: 'lesson: Line one' })],
    ['a frame with no index line', indexJson({ text: CONTEXT_FRAME })],
    ['a control character', indexJson({ text: `${TEXT}\u0000` })],
    ['a tab', indexJson({ text: `${TEXT}\tmore` })],
    ['a lone surrogate', indexJson({ text: `${TEXT}\ud800` })],
    ['more characters than the context cap', indexJson({ text: `${TEXT}${'x'.repeat(MAX_CONTEXT_CHARS)}` })],
    ['more lines than the index cap', indexJson({ text: `${CONTEXT_FRAME}${Array.from({ length: 31 }, () => 'lesson: a').join('\n')}` })],
    ['an array', encode('[]')],
    ['null', encode('null')],
    ['text that is not JSON', encode('{"v":1,')],
    ['a byte order mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(indexJson())])],
    ['bytes that are not UTF-8', Buffer.from([0x7b, 0xff, 0x7d])],
    ['no bytes', new Uint8Array(0)],
    ['more bytes than the cap', encode(`{"pad":"${'x'.repeat(INDEX_MAX_BYTES)}"}`)],
  ])('refuses an index file with %s', (_name, bytes) => {
    expect(parseIndexFile(bytes)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });

  it('accepts an index of 30 lines and the full context cap, and refuses to encode one over the cap', () => {
    const lines = Array.from({ length: 30 }, () => `lesson: ${'a'.repeat(100)}`).join('\n');
    expect(parseIndexFile(indexJson({ text: `${CONTEXT_FRAME}${lines}` })).ok).toBe(true);
    const over = encodeIndexFile({
      project: PROJECT_ID as never, generation: 1, revision: 1, text: `${TEXT}${'x'.repeat(MAX_CONTEXT_CHARS)}`, items: [],
    });
    expect(over).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });

  it('writes and reads the hint and the marker strictly', () => {
    expect(good(parseHint(good(encodeHint({ startedMs: T0, cursor: 7 }))))).toEqual({ startedMs: T0, cursor: 7 });
    for (const bad of ['{"v":1,"startedMs":1}', '{"v":2,"startedMs":1,"cursor":1}', '{"v":1,"startedMs":-1,"cursor":1}',
      '{"v":1,"startedMs":1,"cursor":1,"x":1}', '[]', 'x']) {
      expect(parseHint(encode(bad)), bad).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    }
    expect(encodeHint({ startedMs: 1.5, cursor: 1 })).toMatchObject({ ok: false });
    expect(parseMarker(encodeMarker())).toEqual(ok(true));
    for (const bad of ['{}', '{"v":2}', '{"v":1,"x":1}', 'x', '']) {
      expect(parseMarker(encode(bad)), bad).toMatchObject({ ok: false });
    }
  });

  it('names the files of the hook path and the temporary names that a purge removes', () => {
    expect([INDEX_FILE, HINT_FILE, MARKER_FILE].every(isHookFileName)).toBe(true);
    for (const name of ['index.json.0123456789abcdef.tmp', 'spawn-hint.json.fedcba9876543210.tmp', 'forget-pending.json.0000000000000000.tmp']) {
      expect(isTransientName(name), name).toBe(true);
    }
    for (const name of ['curation.db', 'errors.log', 'index.json.tmp', 'index.json.XYZ.tmp', 'index.json.0123456789abcdef.tmp2', 'other.json.0123456789abcdef.tmp']) {
      expect(isHookFileName(name), name).toBe(false);
    }
    expect(HINT_WINDOW_MS).toBe(60_000);
  });
});

describe('guarded files in the curation folder', () => {
  // TP-38
  it('replaces a file whole, private, with no temporary file left', () => {
    const env = setup();
    const writer: FileDeps = { archive };
    good(writeGuarded(env.project, INDEX_FILE, encode('first'), writer));
    good(writeGuarded(env.project, INDEX_FILE, encode('second'), writer));

    expect(readFileSync(pathIn(env, INDEX_FILE), 'utf8')).toBe('second');
    expect(modeOf(pathIn(env, INDEX_FILE))).toBe(0o600);
    expect(folderNames(env)).toEqual([INDEX_FILE]);
    expect(good(readGuarded(env.project, INDEX_FILE, 64, archive))?.bytes.toString('utf8')).toBe('second');
  });

  it('reads an absent file as undefined and refuses a file over the byte cap before it parses', () => {
    const env = setup();
    expect(good(readGuarded(env.project, INDEX_FILE, 64, archive))).toBeUndefined();
    good(writeGuarded(env.project, INDEX_FILE, encode('x'.repeat(65)), { archive }));
    expect(readGuarded(env.project, INDEX_FILE, 64, archive)).toMatchObject({ ok: false, error: { code: 'INPUT_TOO_LARGE' } });
    expect(good(readGuarded(env.project, INDEX_FILE, 65, archive))?.bytes.length).toBe(65);
  });

  // TP-38
  it('refuses a link, a file of the wrong mode and a refused guard, and changes nothing', () => {
    const env = setup();
    const outside = join(env.root, 'outside.txt');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, pathIn(env, INDEX_FILE));
    expect(readGuarded(env.project, INDEX_FILE, 64, archive)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(writeGuarded(env.project, INDEX_FILE, encode('new'), { archive })).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(removeGuarded(env.project, INDEX_FILE, archive)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(readFileSync(outside, 'utf8')).toBe('outside');
    expect(lstatSync(pathIn(env, INDEX_FILE)).isSymbolicLink()).toBe(true);
    expect(folderNames(env)).toEqual([INDEX_FILE]);
  });

  it('refuses a file that others can read, and a guard that refuses the path', () => {
    const env = setup();
    writeFileSync(pathIn(env, INDEX_FILE), 'mine', { mode: 0o600 });
    chmodSync(pathIn(env, INDEX_FILE), 0o644);
    expect(readGuarded(env.project, INDEX_FILE, 64, archive)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(writeGuarded(env.project, INDEX_FILE, encode('new'), { archive })).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(readFileSync(pathIn(env, INDEX_FILE), 'utf8')).toBe('mine');

    const second = setup();
    const refused = { archive: refusing(rel => rel.endsWith('.tmp')) };
    expect(writeGuarded(second.project, INDEX_FILE, encode('new'), refused)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(folderNames(second)).toEqual([]);
  });

  it('removes a file, and reports an absent file as not removed', () => {
    const env = setup();
    good(writeGuarded(env.project, INDEX_FILE, encode('x'), { archive }));
    expect(good(removeGuarded(env.project, INDEX_FILE, archive))).toBe(true);
    expect(good(removeGuarded(env.project, INDEX_FILE, archive))).toBe(false);
    expect(folderNames(env)).toEqual([]);
  });

  it('tries again when an identical writer replaced the file in between, at most three times', () => {
    const env = setup();
    good(writeGuarded(env.project, INDEX_FILE, encode('first'), { archive }));
    const watch = swapWhenTemporaryFileIsMade(env, 2);
    good(writeGuarded(env.project, INDEX_FILE, encode('second'), { archive }));
    expect(watch.swaps()).toBe(2);
    expect(readFileSync(pathIn(env, INDEX_FILE), 'utf8')).toBe('second');
    expect(folderNames(env)).toEqual([INDEX_FILE]);
  });

  it('gives up after three attempts when the file changes every time, and leaves no temporary file', () => {
    const env = setup();
    good(writeGuarded(env.project, INDEX_FILE, encode('first'), { archive }));
    const watch = swapWhenTemporaryFileIsMade(env, Number.POSITIVE_INFINITY);
    expect(writeGuarded(env.project, INDEX_FILE, encode('second'), { archive })).toMatchObject({
      ok: false, error: { code: 'CONCURRENT_CHANGE' },
    });
    expect(watch.swaps()).toBe(3);
    expect(readFileSync(pathIn(env, INDEX_FILE), 'utf8')).toBe('other');
    expect(folderNames(env)).toEqual([INDEX_FILE]);
  });
});

describe('the index file writer', () => {
  function seed(env: StoreEnv): number {
    return commitItems(env, [
      put('alpha', 'lesson', 'Run the check before a commit'),
      put('beta', 'decision', 'Keep the loader free of the store'),
      put('gone', 'pitfall', 'A retired note', { state: 'retired', activeSinceMs: null }),
      put('cand', 'lesson', 'A candidate note', { state: 'candidate', activeSinceMs: null }),
    ]);
  }

  // TP-33, TP-45
  it('writes the framed index of the active items with the project, the generation and the revision', () => {
    const env = setup();
    const revision = seed(env);

    expect(good(refreshIndexFile(env.store, depsOf(), limit))).toBe('written');

    const file = good(parseIndexFile(readFileSync(pathIn(env, INDEX_FILE))));
    expect(file).toMatchObject({
      v: 3, project: PROJECT_ID, generation: 1, revision,
      text: `${CONTEXT_FRAME}decision: Keep the loader free of the store\nlesson: Run the check before a commit`,
      items: [{ id: itemId('beta'), body: 'Body beta' }, { id: itemId('alpha'), body: 'Body alpha' }],
    });
    expect(modeOf(pathIn(env, INDEX_FILE))).toBe(0o600);
    expect(folderNames(env)).toEqual([INDEX_FILE]);
  });

  // TP-45
  it('follows the store: a retired item leaves the file, and an empty index removes it', () => {
    const env = setup();
    seed(env);
    good(refreshIndexFile(env.store, depsOf(), limit));
    commitItems(env, [put('alpha', 'lesson', 'Run the check before a commit', { state: 'retired', activeSinceMs: null })]);
    expect(good(refreshIndexFile(env.store, depsOf(), limit))).toBe('written');
    expect(readFileSync(pathIn(env, INDEX_FILE), 'utf8')).not.toContain('Run the check');
    commitItems(env, [put('beta', 'decision', 'Keep the loader free of the store', { state: 'retired', activeSinceMs: null })]);
    expect(good(refreshIndexFile(env.store, depsOf(), limit))).toBe('removed');
    expect(existsSync(pathIn(env, INDEX_FILE))).toBe(false);
  });

  // TP-40
  it('leaves no file for a disabled identity', () => {
    const env = setup();
    seed(env);
    good(refreshIndexFile(env.store, depsOf(), limit));
    rawDb(env, db => db.exec('UPDATE identity SET enabled = 0 WHERE id = 1'));
    expect(good(refreshIndexFile(env.store, depsOf(), limit))).toBe('removed');
    expect(existsSync(pathIn(env, INDEX_FILE))).toBe(false);
  });

  // TP-95
  it('leaves no index file and a marker while a forget is pending, and restores the index when it ends', () => {
    const env = setup();
    seed(env);
    good(refreshIndexFile(env.store, depsOf(), limit));
    rawDb(env, db => db.prepare(`INSERT INTO pending_purges (token, session_id, created_ms, confirmed) VALUES ('token-aaaaaaaaaaaaaaaa', ?, ?, 0)`)
      .run(sessionId(1), T0));

    expect(good(refreshIndexFile(env.store, depsOf(), limit))).toBe('removed');
    expect(existsSync(pathIn(env, INDEX_FILE))).toBe(false);
    expect(good(forgetPending(env.project, archive))).toBe(true);

    rawDb(env, db => db.exec('DELETE FROM pending_purges'));
    expect(good(refreshIndexFile(env.store, depsOf(), limit))).toBe('written');
    expect(existsSync(pathIn(env, INDEX_FILE))).toBe(true);
    expect(good(forgetPending(env.project, archive))).toBe(false);
    expect(folderNames(env)).toEqual([INDEX_FILE]);
  });

  // TP-4
  it('drops an item that fails the secret scan at render, and keeps the others', () => {
    const env = setup();
    commitItems(env, [put('alpha', 'lesson', 'Keep this note'), put('beta', 'lesson', 'Flagged zzsecret note')]);
    const scanning: IndexFileDeps['archive'] = {
      guardPath: archive.guardPath,
      scanSecrets: text => ok({ hits: text.includes('zzsecret') ? [{ ruleId: 'fixture', start: 0, end: 1 }] : [] }),
    };

    expect(good(refreshIndexFile(env.store, depsOf({ archive: scanning }), limit))).toBe('written');

    const text = good(parseIndexFile(readFileSync(pathIn(env, INDEX_FILE)))).text;
    expect(text).toContain('Keep this note');
    expect(text).not.toContain('zzsecret');
  });

  it('does not replace the index when consent ends during rendering', () => {
    const env = setup();
    seed(env);
    good(refreshIndexFile(env.store, depsOf(), limit));
    const path = pathIn(env, INDEX_FILE);
    const before = readFileSync(path);
    commitItems(env, [put('delta', 'lesson', 'A newer note')]);
    let current = true;
    const scanning = { ...archive, scanSecrets: () => { current = false; return ok({ hits: [] }); } };
    const deps = { archive: scanning, canWrite: () => current };
    good(refreshIndexFile(env.store, deps, limit));
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('removes the old file when the new one cannot be written, so that no stale index stays', () => {
    const env = setup();
    seed(env);
    good(refreshIndexFile(env.store, depsOf(), limit));
    commitItems(env, [put('delta', 'lesson', 'A newer note')]);

    const refreshed = refreshIndexFile(env.store, depsOf({ archive: refusing(rel => rel.endsWith('.tmp')) }), limit);

    expect(refreshed).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(existsSync(pathIn(env, INDEX_FILE))).toBe(false);
    expect(folderNames(env)).toEqual([]);
  });

  // TP-41
  it('holds its read transaction until the file is in place, so that no commit can pass a stale index', () => {
    const env = setup();
    seed(env);
    good(refreshIndexFile(env.store, depsOf(), limit));
    commitItems(env, [put('delta', 'lesson', 'A newer note')]);
    const probes: string[] = [];
    hookFs('renameSync', args => {
      if (!String(args[1]).endsWith(INDEX_FILE)) return;
      const other = new DatabaseSync(env.dbPath);
      try {
        other.exec('PRAGMA busy_timeout = 0');
        other.exec('BEGIN IMMEDIATE');
        other.exec(`UPDATE identity SET store_revision = store_revision + 1 WHERE id = 1`);
        try {
          other.exec('COMMIT');
          probes.push('committed');
        } catch {
          probes.push('busy');
          other.exec('ROLLBACK');
        }
      } finally {
        other.close();
      }
    });

    expect(good(refreshIndexFile(env.store, depsOf(), limit))).toBe('written');

    expect(probes).toEqual(['busy']);
  });

  // TP-41
  it('writes no byte of the store: the revision and the rows stay as they were', () => {
    const env = setup();
    const revision = seed(env);
    good(refreshIndexFile(env.store, depsOf(), limit));
    expect(rawDb(env, db => db.prepare('SELECT store_revision AS revision FROM identity WHERE id = 1').get())).toEqual({ revision });
  });

  it('removes the file at the call of a caller that must fail when it stays, and reports a link at its place', () => {
    const env = setup();
    expect(good(removeIndexFile(env.project, archive))).toBeUndefined();
    symlinkSync(join(env.root, 'elsewhere'), pathIn(env, INDEX_FILE));
    expect(removeIndexFile(env.project, archive)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(lstatSync(pathIn(env, INDEX_FILE)).isSymbolicLink()).toBe(true);
  });
});

describe('the spawn hint and the forget marker', () => {
  const next = { startedMs: T0, cursor: 12 };

  it('reads an absent hint, a hint, and a file that does not parse as no hint that a start replaces', () => {
    const env = setup();
    expect(good(readHint(env.project, archive))).toEqual({ hint: undefined, stat: undefined });
    expect(good(claimStart(env.project, good(readHint(env.project, archive)), next, { archive }))).toBe('claimed');
    expect(good(readHint(env.project, archive))).toMatchObject({ hint: next, stat: expect.anything() });
    writeFileSync(pathIn(env, HINT_FILE), 'garbage', { mode: 0o600 });
    const seen = good(readHint(env.project, archive));
    expect(seen.hint).toBeUndefined();
    expect(seen.stat).toBeDefined();
    expect(good(claimStart(env.project, seen, { startedMs: T0 + 1, cursor: 13 }, { archive }))).toBe('claimed');
    expect(good(readHint(env.project, archive)).hint).toEqual({ startedMs: T0 + 1, cursor: 13 });
    expect(folderNames(env)).toEqual([HINT_FILE]);
    expect(modeOf(pathIn(env, HINT_FILE))).toBe(0o600);
  });

  // TP-75
  it('lets exactly one of two callers that saw the same hint take the start', () => {
    const env = setup();
    good(claimStart(env.project, good(readHint(env.project, archive)), next, { archive }));
    const seenByBoth = good(readHint(env.project, archive));

    const first = good(claimStart(env.project, seenByBoth, { startedMs: T0 + 100, cursor: 20 }, { archive }));
    const second = good(claimStart(env.project, seenByBoth, { startedMs: T0 + 101, cursor: 21 }, { archive }));

    expect([first, second]).toEqual(['claimed', 'lost']);
    expect(good(readHint(env.project, archive)).hint).toEqual({ startedMs: T0 + 100, cursor: 20 });
    expect(folderNames(env)).toEqual([HINT_FILE]);
  });

  // TP-75
  it('lets exactly one of two callers that saw no hint take the start, and leaves no temporary file', () => {
    const env = setup();
    const seenByBoth = good(readHint(env.project, archive));

    const first = good(claimStart(env.project, seenByBoth, next, { archive }));
    const second = good(claimStart(env.project, seenByBoth, { startedMs: T0 + 1, cursor: 99 }, { archive }));

    expect([first, second]).toEqual(['claimed', 'lost']);
    expect(good(readHint(env.project, archive)).hint).toEqual(next);
    expect(folderNames(env)).toEqual([HINT_FILE]);
  });

  it('refuses a link at the hint path, a hint that others can read and a refused guard', () => {
    const env = setup();
    symlinkSync(join(env.root, 'elsewhere'), pathIn(env, HINT_FILE));
    expect(readHint(env.project, archive)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(claimStart(env.project, { hint: undefined, stat: undefined }, next, { archive }))
      .toMatchObject({ ok: false });
    expect(lstatSync(pathIn(env, HINT_FILE)).isSymbolicLink()).toBe(true);
    expect(claimStart(env.project, { hint: undefined, stat: undefined }, next, { archive: refusing(() => true) }))
      .toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(encodeHint({ startedMs: -1, cursor: 0 })).toMatchObject({ ok: false });
    expect(claimStart(env.project, { hint: undefined, stat: undefined }, { startedMs: -1, cursor: 0 }, { archive }))
      .toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });

  // TP-77
  it('writes and removes the marker, and reads a marker that does not parse as no marker', () => {
    const env = setup();
    expect(good(forgetPending(env.project, archive))).toBe(false);
    good(writeMarker(env.project, { archive }));
    expect(good(forgetPending(env.project, archive))).toBe(true);
    expect(good(removeMarker(env.project, archive))).toBe(true);
    expect(good(removeMarker(env.project, archive))).toBe(false);
    writeFileSync(pathIn(env, MARKER_FILE), '{}', { mode: 0o600 });
    expect(good(forgetPending(env.project, archive))).toBe(false);
  });
});
