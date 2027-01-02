import fs, {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { runGit } from '../../../tests/helpers/git.js';
import { createPrivate } from '../src/fsx.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import {
  ITEM_MAX_BYTES, claimOverflow, deriveCheckout, enqueue, listQueue, queueHasWork, raiseOverflow, readQueueItem,
  releaseOverflow, removeQueueEntries, removeStaleTemps,
} from '../src/capture/queue.js';
import type { WorkInput } from '../src/capture/queue.js';
import { rulesFor } from '../src/system.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(() => rmSync(p.root, { recursive: true }));

const queueDir = () => join(p.root, archivePath(NAMES.queueDir));
const names = () => readdirSync(queueDir()).sort();
const input = (over: Partial<WorkInput> = {}): WorkInput =>
  ({ event: 'Stop', sessionId: SESSION, agentId: null, checkout: 'p', ...over });

describe('enqueue', () => {
  it('writes one item with ids only, mode 0600, and leaves no temp name', async () => {
    expect(unwrap(await enqueue(p, input({ event: 'SubagentStop', agentId: 'agent-1' as never, checkout: 'l:feature' })))).toBe('queued');
    const [name] = names();
    expect(names()).toHaveLength(1);
    expect(name).toMatch(/^\d{16}-[A-Za-z0-9_-]+\.json$/);
    const path = join(queueDir(), name ?? '');
    expect(statSync(path).mode & 0o7777).toBe(0o600);
    const item: Record<string, unknown> = JSON.parse(readFileSync(path, 'utf8'));
    expect(Object.keys(item).sort()).toEqual(['agent_id', 'at', 'checkout', 'event', 'session_id', 'v']);
    expect(item).toMatchObject({ v: 1, event: 'SubagentStop', session_id: SESSION, agent_id: 'agent-1', checkout: 'l:feature' });
    expect(readFileSync(path).length).toBeLessThanOrEqual(ITEM_MAX_BYTES);
  });

  it('makes no sync call, and the item is complete when the call returns', () => {
    const syncs = (['fsync', 'fsyncSync', 'fdatasync', 'fdatasyncSync'] as const).map(name => vi.spyOn(fs, name));
    const calls = () => syncs.reduce((total, spy) => total + spy.mock.calls.length, 0);
    syncBuiltinESMExports();
    try {
      expect(unwrap(enqueue(p, input()))).toBe('queued');
      expect(calls()).toBe(0);
      const [name = '', ...rest] = names();
      expect(rest).toEqual([]);
      expect(unwrap(readQueueItem(p, name))).toMatchObject({ event: 'Stop', session_id: SESSION });
      // A synced write shows that the count sees the calls of the archive.
      unwrap(createPrivate(join(p.root, 'control'), ''));
      expect(calls()).toBeGreaterThan(0);
    } finally {
      for (const spy of syncs) spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('shares one 30 ms wait between a held queue target and temp cleanup', () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const held = () => { throw Object.assign(new Error('File is held'), { code: 'EBUSY' }); };
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { now += 5; held(); });
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(held);
    const wait = vi.spyOn(Atomics, 'wait').mockImplementation((_view, _index, _value, ms = 0) => {
      now += ms;
      return 'timed-out';
    });
    syncBuiltinESMExports();
    try {
      expect(enqueue(p, input(), { rules: rulesFor('win32') })).toMatchObject({ error: { code: 'IO_ERROR' } });
      expect(rename.mock.calls.length).toBeGreaterThan(1);
      expect(unlink).toHaveBeenCalled();
      expect(now).toBeLessThanOrEqual(30);
      expect(names()).toEqual([expect.stringContaining(NAMES.queueTempPrefix)]);
    } finally {
      clock.mockRestore();
      rename.mockRestore();
      unlink.mockRestore();
      wait.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each(['target', 'temp', 'edited temp'])('keeps other bytes at the queue %s name after a wait', which => {
    const next = join(p.root, 'next');
    writeFileSync(next, 'other item', { mode: 0o600 });
    let changed = '';
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      changed = String(which === 'target' ? to : from);
      throw Object.assign(new Error('File is held'), { code: 'EBUSY' });
    });
    const wait = vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
      if (which === 'edited temp') writeFileSync(changed, 'other item');
      else fs.renameSync(next, changed);
      return 'timed-out';
    });
    syncBuiltinESMExports();
    try {
      expect(enqueue(p, input(), { rules: rulesFor('win32') })).toMatchObject({ error: { code: 'CONCURRENT_CHANGE' } });
      expect(readFileSync(changed, 'utf8')).toBe('other item');
      expect(names()).toHaveLength(1);
    } finally {
      clock.mockRestore();
      rename.mockRestore();
      wait.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('writes no item and raises the overflow flag once the queue holds its bound', async () => {
    for (let i = 0; i < 3; i += 1) unwrap(await enqueue(p, input(), { bound: 3, clock: () => 1_000 + i }));
    expect(unwrap(await enqueue(p, input(), { bound: 3 }))).toBe('overflow');
    expect(unwrap(await enqueue(p, input(), { bound: 3 }))).toBe('overflow');
    expect(names().filter(name => !name.startsWith('.'))).toHaveLength(3);
    expect(names()).toContain(NAMES.queueOverflow);
  });

  it('counts a queue folder with more names than its listing cap as full', async () => {
    mkdirSync(queueDir(), { mode: 0o700 });
    for (let i = 0; i < 1_030; i += 1) writeFileSync(join(queueDir(), `.tmp-${i}`), '', { mode: 0o600 });
    expect(unwrap(await enqueue(p, input(), { bound: 1 }))).toBe('overflow');
  });

  it('writes nothing when the queue folder fails the guard', async () => {
    mkdirSync(queueDir(), { mode: 0o700 });
    chmodSync(queueDir(), 0o755);
    const result = await enqueue(p, input());
    expect(result.ok ? 'ok' : result.error.code).toBe('UNTRUSTED_FILE');
    expect(readdirSync(queueDir())).toEqual([]);
  });

  it('writes nothing when the queue folder is a link', async () => {
    const outside = join(p.root, 'outside');
    mkdirSync(outside, { mode: 0o700 });
    symlinkSync(outside, queueDir());
    const result = await enqueue(p, input());
    expect(result.ok ? 'ok' : result.error.code).toBe('UNTRUSTED_FILE');
    expect(readdirSync(outside)).toEqual([]);
  });

  it('writes nothing, even the queue folder, when lock.db fails the guard', async () => {
    const lock = join(p.root, archivePath(NAMES.lock));
    writeFileSync(lock, '');
    chmodSync(lock, 0o644);
    const result = await enqueue(p, input());
    expect(result.ok ? 'ok' : result.error.code).toBe('UNTRUSTED_FILE');
    expect(existsSync(queueDir())).toBe(false);
  });

  it('writes nothing when state.json fails the guard', async () => {
    const state = join(p.root, archivePath(NAMES.state));
    writeFileSync(state, '{}');
    chmodSync(state, 0o666);
    const result = await enqueue(p, input());
    expect(result.ok ? 'ok' : result.error.code).toBe('UNTRUSTED_FILE');
    expect(existsSync(queueDir())).toBe(false);
  });
});

describe('deriveCheckout', () => {
  it('gives p for the primary checkout and for a subfolder of it', () => {
    mkdirSync(join(p.root, 'packages', 'app'), { recursive: true });
    expect(deriveCheckout(p.root)).toBe('p');
    expect(deriveCheckout(join(p.root, 'packages', 'app'))).toBe('p');
  });

  it('gives l:<name> for a linked worktree, also one named main, also from a subfolder', () => {
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    // Git names a linked worktree by the last part of its folder path.
    for (const name of ['feature', 'main']) {
      const path = join(dirname(p.root), name);
      runGit(p.root, ['worktree', 'add', '-b', `b-${name}`, path]);
      mkdirSync(join(path, 'sub'));
      expect(deriveCheckout(path)).toBe(`l:${name}`);
      expect(deriveCheckout(join(path, 'sub'))).toBe(`l:${name}`);
      rmSync(path, { recursive: true });
    }
  });

  it('names the worktree by the last part of its git folder', () => {
    const linked = join(p.root, 'linked');
    mkdirSync(linked);
    writeFileSync(join(linked, NAMES.gitDir), `gitdir: ${p.root}/.git/worktrees/main\n`);
    expect(deriveCheckout(linked)).toBe('l:main');
  });

  it.each([
    ['not a worktree path', 'gitdir: /somewhere/.git/modules/sub\n'],
    ['a dot name', 'gitdir: /somewhere/.git/worktrees/..\n'],
    ['a name with a bad character', 'gitdir: /somewhere/.git/worktrees/na me\n'],
    ['no gitdir prefix', '/somewhere/.git/worktrees/x\n'],
    ['an empty target', 'gitdir: \n'],
  ])('gives null for a link file with %s', (_label, text) => {
    const linked = join(p.root, 'odd');
    mkdirSync(linked);
    writeFileSync(join(linked, NAMES.gitDir), text);
    expect(deriveCheckout(linked)).toBeNull();
  });

  it('gives null for a link file over the byte cap', () => {
    const linked = join(p.root, 'big');
    mkdirSync(linked);
    writeFileSync(join(linked, NAMES.gitDir), `gitdir: /x/.git/worktrees/ok\n${'#'.repeat(5_000)}`);
    expect(deriveCheckout(linked)).toBeNull();
  });

  it('gives null for a .git entry that is a link, for no start folder and for a relative one', () => {
    const odd = join(p.root, 'sym');
    mkdirSync(odd);
    symlinkSync(join(p.root, NAMES.gitDir), join(odd, NAMES.gitDir));
    expect(deriveCheckout(odd)).toBeNull();
    expect(deriveCheckout(undefined)).toBeNull();
    expect(deriveCheckout('relative/path')).toBeNull();
  });

  it('stops the walk at 64 levels', () => {
    const deep = join(p.root, ...Array.from({ length: 70 }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });
    expect(deriveCheckout(deep)).toBeNull();
  });
});

describe('worker side of the queue', () => {
  it('lists valid items oldest first and sets stray names, temps and flags apart', async () => {
    for (const at of [3_000, 1_000, 2_000]) unwrap(await enqueue(p, input(), { clock: () => at }));
    writeFileSync(join(queueDir(), 'junk.txt'), '', { mode: 0o600 });
    writeFileSync(join(queueDir(), `${NAMES.queueTempPrefix}abc`), '', { mode: 0o600 });
    unwrap(raiseOverflow(p));
    const listing = unwrap(listQueue(p));
    expect(listing.items.map(name => Number(name.split('-')[0]))).toEqual([1_000, 2_000, 3_000]);
    expect(listing).toMatchObject({ stray: ['junk.txt'], temps: [`${NAMES.queueTempPrefix}abc`], overflow: true, claimed: false });
  });

  it('reports work for an item, a stray name or a flag, and none for an empty or missing folder', () => {
    expect(unwrap(queueHasWork(p))).toBe(false);
    mkdirSync(queueDir(), { mode: 0o700 });
    expect(unwrap(queueHasWork(p))).toBe(false);
    unwrap(raiseOverflow(p));
    expect(unwrap(queueHasWork(p))).toBe(true);
  });

  it.each([
    ['an extra cwd key', { v: 1, event: 'Stop', session_id: SESSION, agent_id: null, checkout: 'p', at: '2026-12-14T00:00:00Z', cwd: '/x' }],
    ['a path key', { v: 1, event: 'Stop', session_id: SESSION, agent_id: null, checkout: 'p', at: '2026-12-14T00:00:00Z', path: '/x' }],
    ['a bad version', { v: 2, event: 'Stop', session_id: SESSION, agent_id: null, checkout: 'p', at: '2026-12-14T00:00:00Z' }],
    ['a bad session id', { v: 1, event: 'Stop', session_id: 'x', agent_id: null, checkout: 'p', at: '2026-12-14T00:00:00Z' }],
    ['a bad agent id', { v: 1, event: 'Stop', session_id: SESSION, agent_id: '../x', checkout: 'p', at: '2026-12-14T00:00:00Z' }],
    ['a bad checkout', { v: 1, event: 'Stop', session_id: SESSION, agent_id: null, checkout: 'l:..', at: '2026-12-14T00:00:00Z' }],
  ])('refuses an item with %s', async (_label, body) => {
    unwrap(await enqueue(p, input()));
    const name = names()[0] ?? '';
    writeFileSync(join(queueDir(), name), `${JSON.stringify(body)}\n`, { mode: 0o600 });
    const result = readQueueItem(p, name);
    expect(result.ok ? 'ok' : result.error.code).toBe('BAD_INPUT');
  });

  it('refuses an item over the byte cap and reads a good one', async () => {
    unwrap(await enqueue(p, input({ checkout: 'l:feature' })));
    const name = names()[0] ?? '';
    expect(unwrap(readQueueItem(p, name))).toMatchObject({ v: 1, event: 'Stop', session_id: SESSION, checkout: 'l:feature' });
    writeFileSync(join(queueDir(), name), 'x'.repeat(ITEM_MAX_BYTES + 1), { mode: 0o600 });
    const big = readQueueItem(p, name);
    expect(big.ok ? 'ok' : big.error.code).toBe('INPUT_TOO_LARGE');
  });

  it('removes the listed entries and ignores one that is gone', async () => {
    unwrap(await enqueue(p, input()));
    const name = names()[0] ?? '';
    expect(unwrap(removeQueueEntries(p, [name, 'gone.json']))).toBe(1);
    expect(names()).toEqual([]);
  });

  it('removes a temp item older than one hour and keeps a younger one', () => {
    mkdirSync(queueDir(), { mode: 0o700 });
    const old = join(queueDir(), `${NAMES.queueTempPrefix}old`);
    const young = join(queueDir(), `${NAMES.queueTempPrefix}young`);
    for (const path of [old, young]) writeFileSync(path, '', { mode: 0o600 });
    const now = Date.now();
    utimesSync(old, new Date(now - 3_700_000), new Date(now - 3_700_000));
    const removed = unwrap(removeStaleTemps(p, [`${NAMES.queueTempPrefix}old`, `${NAMES.queueTempPrefix}young`], now));
    expect(removed).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(young)).toBe(true);
  });

  it('claims the flag by a rename, continues a claimed pass, and keeps a new flag for the next pass', async () => {
    expect(unwrap(claimOverflow(p))).toBe('none');
    unwrap(await enqueue(p, input()));
    unwrap(raiseOverflow(p));
    expect(unwrap(claimOverflow(p))).toBe('claimed');
    expect(names()).toContain(NAMES.queueOverflowClaimed);
    expect(names()).not.toContain(NAMES.queueOverflow);
    unwrap(raiseOverflow(p));
    expect(unwrap(claimOverflow(p))).toBe('continuing');
    expect(names()).toContain(NAMES.queueOverflow);
    unwrap(releaseOverflow(p));
    expect(names()).not.toContain(NAMES.queueOverflowClaimed);
    expect(unwrap(claimOverflow(p))).toBe('claimed');
  });
});
