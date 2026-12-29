import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader, ListLimits, ListedSession } from '../src/agents/readers.js';
import { MAX_PLAIN_BYTES } from '../src/agents/lines.js';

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
