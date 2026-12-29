import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { ok, parseAgentKey } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { MAX_CACHE_BYTES, MAX_CACHE_FOLDERS, MAX_CACHE_SESSIONS, readCache, writeCache } from '../src/agents/cache.js';
import type { AgentsCache, CacheChange, CacheEntry, SessionState } from '../src/agents/cache.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { MAX_PLAIN_BYTES } from '../src/agents/lines.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader, ListLimits, ListedSession } from '../src/agents/readers.js';
import { guardPath, storePath } from '../src/guards.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { AGENTS_CACHE_PATH } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

const codex = AGENT_READERS.find(reader => reader.agent === 'codex') as AgentReader;
const KEY = Buffer.alloc(32, 7);
const AT = '2026-12-29T09:00:00.000Z';

let codexHome: string;
let outside: string;
beforeEach(() => {
  codexHome = realpathSync(mkdtempSync(join(homedir(), 'codex-home-')));
  outside = realpathSync(mkdtempSync(join(homedir(), 'codex-outside-')));
});
afterEach(() => {
  rmSync(codexHome, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

type Raw = Record<string, unknown>;

/** An id in the form of Codex, one for each number. */
const thread = (n: number): string => `01a2c23b-2c5c-7af0-8aa7-${n.toString(16).padStart(12, '0')}`;

interface Rollout {
  readonly cwd?: string;
  readonly at?: string;
  readonly prompts?: readonly string[];
  readonly parent?: string;
  readonly fork?: string;
  /** For a revert file. */
  readonly revert?: string;
  readonly zst?: boolean;
  /** The folder of the file below the Codex home. */
  readonly below?: string;
}

const line = (at: string, type: string, payload: Raw): string => `${JSON.stringify({ timestamp: at, type, payload })}\n`;

function textOf(id: string, { cwd = '/invented', at = AT, prompts = ['Invented request.'], parent, fork, revert }: Rollout): string {
  const meta = line(at, 'session_meta', {
    id, session_id: id, timestamp: at, cwd, originator: 'archive_probe', source: 'vscode', history_mode: 'legacy',
    cli_version: '0.180.0', git: { branch: 'main' },
    ...(parent === undefined ? {} : { parent_thread_id: parent }),
    ...(fork === undefined ? {} : { forked_from_id: fork }),
    ...(revert === undefined ? {} : { history_base: { thread_id: id, end_ordinal_exclusive: 1 } }),
  });
  return meta + prompts.map(message => line(at, 'event_msg', { type: 'user_message', message })).join('');
}

const fileName = (id: string, spec: Rollout): string =>
  `rollout-2026-12-29T09-00-00-${id}${spec.revert === undefined ? '' : `_${spec.revert}`}.jsonl${spec.zst ? '.zst' : ''}`;

const packed = (text: string): Buffer => zstdCompressSync(text, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });

function rollout(id: string, spec: Rollout = {}): string {
  const path = join(codexHome, spec.below ?? 'sessions/2026/12/29', fileName(id, spec));
  mkdirSync(dirname(path), { recursive: true });
  const text = textOf(id, spec);
  writeFileSync(path, spec.zst ? packed(text) : text);
  return path;
}

const places = (): readonly string[] => [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')];
const listed = (limits: ListLimits = LIST_LIMITS) => unwrap(codex.list(places(), limits));
const ids = (sessions: readonly ListedSession[]): readonly string[] => sessions.map(session => session.id).toSorted();
const sessionOf = (id: string): ListedSession => listed().sessions.find(session => session.id === id) as ListedSession;

describe('the cache of the scan', () => {
  const HASH = 'a'.repeat(32);
  const OTHER_HASH = 'b'.repeat(32);
  const SESSION = unwrap(sessionIdFor('reader', unwrap(parseAgentKey('codex')), thread(1)));
  let p: ProjectRef;
  let path: string;
  beforeEach(() => {
    p = unwrap(checkActiveProject(initializedRoot(true)));
    unwrap(repairAtStart(p));
    path = storePath(p, AGENTS_CACHE_PATH);
  });
  afterEach(() => {
    rmSync(p.root, { recursive: true, force: true });
  });

  const ours = (state: SessionState): CacheEntry =>
    ({ kind: 'ours', id: SESSION, start: AT, from: [OTHER_HASH], state, sig: HASH, cover: '', pass: '' });
  const change = (over: Partial<CacheChange> = {}): CacheChange =>
    ({ sessions: new Map(), folders: [], stamp: null, listed: new Set(), ...over });
  const put = (content: unknown): void => writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
  const stored = (): AgentsCache => unwrap(readCache(p));
  const EMPTY = { sessions: new Map(), folders: [], stamp: null };

  it('is empty when there is no file', () => {
    expect(stored()).toEqual(EMPTY);
  });

  it('keeps each kind of entry', () => {
    const entries = new Map<string, CacheEntry>([
      [HASH, ours('held')],
      [OTHER_HASH, { kind: 'other' }],
      ['c'.repeat(32), { kind: 'gone', day: '2026-12-29', folders: 2 }],
      ['d'.repeat(32), { kind: 'open', tries: 3, pass: AT }],
      ['e'.repeat(32), { kind: 'bad', sig: HASH }],
      ['f'.repeat(32), { kind: 'large', sig: HASH, name: 'rollout-invented.jsonl.zst' }],
      ['0'.repeat(32), { kind: 'large', sig: HASH }],
    ]);

    unwrap(writeCache(p, change({ sessions: entries, folders: ['/invented/work'], stamp: AT })));

    expect(stored()).toEqual({ sessions: entries, folders: ['/invented/work'], stamp: AT });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(expect.objectContaining({ held: [SESSION] }));
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  const good = { v: 1, stamp: null, folders: [], sessions: {}, held: [] };

  it.each([
    ['bytes that are not JSON', '{'],
    ['another version', { ...good, v: 2 }],
    ['a field that it does not know', { ...good, more: 1 }],
    ['a missing field', { v: 1, stamp: null, folders: [], sessions: {} }],
    ['a folder that is not absolute', { ...good, folders: ['work'] }],
    ['a key that is no hash', { ...good, sessions: { __proto__x: { kind: 'other' } } }],
    ['an entry of an unknown kind', { ...good, sessions: { [HASH]: { kind: 'new' } } }],
    ['an entry of another project with a field more', { ...good, sessions: { [HASH]: { kind: 'other', name: 'x' } } }],
    ['an entry with a wrong value', { ...good, sessions: { [HASH]: { ...ours('done'), state: 'gone' } } }],
    ['more bytes than the limit', `${JSON.stringify(good)}${' '.repeat(MAX_CACHE_BYTES)}`],
  ])('counts a file with %s as empty, and writes over it', (_name, content) => {
    put(content);

    expect(stored()).toEqual(EMPTY);
    unwrap(writeCache(p, change({ stamp: AT })));

    expect(stored().stamp).toBe(AT);
  });

  it('keeps what another writer added, and only adds folders', () => {
    unwrap(writeCache(p, change({ sessions: new Map([[HASH, ours('done')]]), folders: ['/invented/one'], stamp: AT })));

    unwrap(writeCache(p, change({ sessions: new Map([[OTHER_HASH, { kind: 'other' }]]), folders: ['/invented/two'] })));

    expect(stored()).toEqual({
      sessions: new Map<string, CacheEntry>([[HASH, ours('done')], [OTHER_HASH, { kind: 'other' }]]),
      folders: ['/invented/one', '/invented/two'], stamp: AT,
    });
  });

  it('keeps at most the limit of folders, the earlier ones first, and says so', () => {
    const many = Array.from({ length: MAX_CACHE_FOLDERS + 1 }, (_value, at) => `/invented/${at}`);

    const written = unwrap(writeCache(p, change({ folders: many })));

    expect(written.limited).toBe(true);
    expect([stored().folders.length, stored().folders[0]]).toEqual([MAX_CACHE_FOLDERS, '/invented/0']);
  });

  it('keeps the listed sessions when there are more than the limit', () => {
    const many = new Map<string, CacheEntry>(Array.from({ length: MAX_CACHE_SESSIONS }, (_value, at) =>
      [at.toString(16).padStart(32, '0'), { kind: 'other' }] as const));
    unwrap(writeCache(p, change({ sessions: many })));

    const written = unwrap(writeCache(p, change({ sessions: new Map([[HASH, { kind: 'other' }]]), listed: new Set([HASH]) })));

    expect(written.limited).toBe(true);
    expect([stored().sessions.size, stored().sessions.has(HASH)]).toEqual([MAX_CACHE_SESSIONS, true]);
  });

  it('is written under the main lock', () => {
    const inside = unwrap(withLock(p, 100, 5_000, () => ok(writeCache(p, change({ stamp: AT }), { waitMs: 0 }))));

    expect(inside).toEqual({ ok: false, error: expect.objectContaining({ code: 'LOCK_BUSY' }) });
    expect(stored()).toEqual(EMPTY);
  });

  it('is a file that the store guards know, and a link in its place is refused', () => {
    put(good);
    expect(guardPath(p, AGENTS_CACHE_PATH, 'read').ok).toBe(true);
    rmSync(path);
    symlinkSync(join(outside, 'target'), path);

    expect(readCache(p)).toEqual({ ok: false, error: expect.objectContaining({ code: 'UNTRUSTED_FILE' }) });
    expect(writeCache(p, change())).toEqual({ ok: false, error: expect.objectContaining({ code: 'UNTRUSTED_FILE' }) });
  });
});

describe('the list of the readers', () => {
  it('holds Codex only', () => {
    expect(AGENT_READERS.map(reader => reader.agent)).toEqual(['codex']);
  });

  it('is not loaded by the modules that start the worker', () => {
    const src = resolve(import.meta.dirname, '../src');
    const seen = new Set<string>();
    const queue = ['handlers.ts', 'capture/spawn.ts', 'agents/table.ts'].map(file => join(src, file));
    for (let at = 0; at < queue.length && at < 500; at += 1) {
      const file = queue[at] as string;
      // A type import loads nothing.
      for (const [, from] of readFileSync(file, 'utf8').matchAll(/^(?:import|export) (?!type )[^;]*?'(\.[^']*)\.js';/gmu)) {
        const next = `${resolve(dirname(file), from as string)}.ts`;
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    expect(seen.size).toBeGreaterThan(3);
    expect([...seen].filter(file => /agents\/(?:readers|scan|codex)\.ts$/u.test(file))).toEqual([]);
  });

  it('lists the rollout files of both folders, and a revert file with its thread', () => {
    rollout(thread(1), { revert: thread(9) });
    rollout(thread(1));
    rollout(thread(2), { zst: true, below: 'archived_sessions' });
    writeFileSync(join(codexHome, 'sessions', 'history.jsonl'), '{}\n');
    writeFileSync(join(codexHome, 'sessions', 'rollout-notes.txt'), 'x');

    const found = listed();

    expect(found.limited).toBe(false);
    expect(ids(found.sessions)).toEqual([thread(1), thread(2)]);
    expect(sessionOf(thread(1)).files.map(file => file.name)).toEqual([
      fileName(thread(1), {}), fileName(thread(1), { revert: thread(9) }),
    ]);
    expect(sessionOf(thread(2)).files.map(file => [file.name, file.size > 0, file.mtimeMs > 0]))
      .toEqual([[fileName(thread(2), { zst: true }), true, true]]);
  });

  it('takes one file of a thread that is there plain and compressed', () => {
    rollout(thread(1));
    rollout(thread(1), { zst: true });
    rollout(thread(1), { below: 'archived_sessions' });

    expect(sessionOf(thread(1)).files.map(file => file.path))
      .toEqual([join(codexHome, 'sessions/2026/12/29', fileName(thread(1), {}))]);
  });

  it('does not follow a link out of the place of the agent', () => {
    rollout(thread(1));
    const real = join(outside, fileName(thread(2), {}));
    writeFileSync(real, textOf(thread(2), {}));
    symlinkSync(outside, join(codexHome, 'sessions', 'linked-folder'));
    symlinkSync(real, join(codexHome, 'sessions', fileName(thread(2), {})));

    expect(ids(listed().sessions)).toEqual([thread(1)]);
  });

  it('gives nothing for a place that is not there', () => {
    expect(listed()).toEqual({ sessions: [], limited: false });
  });

  it.each([
    ['the depth', { ...LIST_LIMITS, depth: 2 }, 0],
    ['the folders', { ...LIST_LIMITS, folders: 2 }, 0],
    ['the files', { ...LIST_LIMITS, files: 1 }, 1],
  ])('stops at the limit of %s and says so', (_name, limits, count) => {
    rollout(thread(1));
    rollout(thread(2));

    const found = listed(limits);

    expect([found.sessions.length, found.limited]).toEqual([count, true]);
  });

  it('reads the first facts of a thread from its first row', () => {
    rollout(thread(1), { cwd: '/invented/work', parent: thread(5), fork: thread(6) });

    expect(codex.head(sessionOf(thread(1)), KEY)).toEqual({
      ok: true,
      value: { nativeId: thread(1), folder: '/invented/work', startedAt: AT, parents: [thread(5), thread(6)] },
    });
  });

  it('gives no facts for a thread with no first file', () => {
    rollout(thread(1), { revert: thread(9) });

    expect(codex.head(sessionOf(thread(1)), KEY)).toEqual(expect.objectContaining({ ok: false }));
  });

  it('makes the source of all files of a thread', () => {
    rollout(thread(1));
    rollout(thread(1), { revert: thread(9) });

    expect(unwrap(codex.source(sessionOf(thread(1)), KEY)).session).toEqual(expect.objectContaining({
      nativeId: thread(1), agent: 'codex',
    }));
  });

  it('names the compressed file that is over the limit', () => {
    rollout(thread(1));
    const large = rollout(thread(1), { revert: thread(9), zst: true });
    truncateSync(large, MAX_PLAIN_BYTES + 1);
    const session = sessionOf(thread(1));

    expect(codex.source(session, KEY)).toEqual(expect.objectContaining({ ok: false }));
    expect(codex.tooLarge(session, KEY)).toBe(fileName(thread(1), { revert: thread(9), zst: true }));
  });
});
