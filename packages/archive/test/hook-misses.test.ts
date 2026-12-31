import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs, {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { archivePath } from '../src/guards.js';
import { MAX_HOOK_MISSES, MAX_HOOK_MISS_BYTES, countHookMiss, readHookMisses, removeHookMisses } from '../src/hook-misses.js';
import { checkActiveProject } from '../src/project.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  rmSync(p.root, { recursive: true, force: true });
});

const file = () => join(p.root, archivePath(NAMES.hookMisses));
const content = () => readFileSync(file(), 'utf8');
const TIME = '2026-12-30T10:00:00.000Z';
const text = (count: number, last = TIME) => `{"v":1,"count":${count},"last":"${last}"}\n`;
const seed = (bytes: string, mode = 0o600) => {
  writeFileSync(file(), bytes);
  chmodSync(file(), mode);
};

it('has no count before the first event', () => {
  expect(readHookMisses(p)).toEqual(ok(undefined));
});

it('counts each event, with the time of the last one', () => {
  const before = Date.now();
  expect(countHookMiss(p)).toEqual(ok(undefined));
  const first = unwrap(readHookMisses(p));
  expect(first?.count).toBe(1);
  expect(Date.parse(first?.last ?? '')).toBeGreaterThanOrEqual(before);
  expect(content()).toBe(text(1, first?.last));
  expect(statSync(file()).mode & 0o7777).toBe(0o600);

  seed(text(1));
  expect(countHookMiss(p)).toEqual(ok(undefined));
  const second = unwrap(readHookMisses(p));
  expect(second?.count).toBe(2);
  expect(second?.last).not.toBe(TIME);
});

it('stops at the largest count, and its file stays within the size limit', () => {
  seed(text(MAX_HOOK_MISSES - 1));

  for (let event = 0; event < 2; event += 1) {
    expect(countHookMiss(p)).toEqual(ok(undefined));
    expect(unwrap(readHookMisses(p))?.count).toBe(MAX_HOOK_MISSES);
    expect(statSync(file()).size).toBeLessThanOrEqual(MAX_HOOK_MISS_BYTES);
  }
});

describe('a file that fails its checks', () => {
  it.each([
    ['is not JSON', 'not JSON'],
    ['is empty', ''],
    ['has no count', '{"v":1}\n'],
    ['has a count of zero', text(0)],
    ['has a count past the largest', text(MAX_HOOK_MISSES + 1)],
    ['has a part of a count', text(1.5)],
    ['has no time', text(1, 'yesterday')],
    ['has another version', text(1).replace('"v":1', '"v":2')],
    ['has one field more', `${JSON.stringify({ v: 1, count: 1, last: TIME, x: 1 })}\n`],
    ['is past the size limit', text(1) + ' '.repeat(MAX_HOOK_MISS_BYTES)],
  ])('%s: it is not used, not replaced and not removed', (_name, bytes) => {
    seed(bytes);

    expect(readHookMisses(p).ok).toBe(false);
    expect(countHookMiss(p).ok).toBe(false);
    expect(removeHookMisses(p).ok).toBe(false);
    expect(content() === bytes).toBe(true);
  });

  it('is a link: nothing is read or written through it', () => {
    const target = join(p.root, 'elsewhere.json');
    writeFileSync(target, text(1), { mode: 0o600 });
    symlinkSync(target, file());

    expect(readHookMisses(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(countHookMiss(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(removeHookMisses(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(readlinkSync(file())).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe(text(1));
  });

  it('has another mode: it stays as it is', () => {
    seed(text(1), 0o644);

    expect(countHookMiss(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(removeHookMisses(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(content()).toBe(text(1));
    expect(lstatSync(file()).mode & 0o7777).toBe(0o644);
  });
});

it('gives a code, and does not throw, when the folder can not be written', () => {
  const folder = join(p.root, archivePath(''));
  chmodSync(folder, 0o500);
  try {
    expect(countHookMiss(p).ok).toBe(false);
  } finally {
    chmodSync(folder, 0o700);
  }
});

/** The names in the store folder that come from the count: the file and any temporary file next to it. */
const countNames = (): readonly string[] =>
  readdirSync(join(p.root, archivePath(''))).filter(name => name.includes(NAMES.hookMisses));

it.each([
  ['a folder', () => mkdirSync(file(), { mode: 0o700 })],
  ['a pipe', () => { execFileSync('mkfifo', ['-m', '600', file()], { timeout: 10_000, killSignal: 'SIGKILL' }); }],
])('gives a code, and does not wait, when %s stands in place of the file', (_name, make) => {
  make();

  expect(countHookMiss(p).ok).toBe(false);
});

it.each(['openSync', 'renameSync'] as const)('leaves no temporary file when the disk is full at %s', name => {
  const real = fs[name] as (...args: unknown[]) => unknown;
  let refused = 0;
  vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
    // `renameSync` puts the new file at its second argument.
    if (String(args[name === 'openSync' ? 0 : 1]).includes(NAMES.hookMisses)) {
      refused += 1;
      throw Object.assign(new Error('fixture ENOSPC'), { code: 'ENOSPC' });
    }
    return real(...args);
  }) as never);
  syncBuiltinESMExports();

  expect(countHookMiss(p).ok).toBe(false);

  expect([refused > 0, countNames()]).toEqual([true, []]);
});

it('gives an error and no crash when the system refuses each byte of the file, as a full disk does', () => {
  const tools = realpathSync(mkdtempSync(join(homedir(), 'limit-')));
  const limited = join(tools, 'no-file-size.sh');
  writeFileSync(limited, '#!/bin/sh\ntrap \'\' XFSZ\nulimit -f 0\nexec "$@"\n', { mode: 0o755 });
  const script = join(tools, 'count.mjs');
  const dist = new URL('../dist/', import.meta.url).href;
  writeFileSync(script, [
    `const { checkActiveProject } = await import(${JSON.stringify(`${dist}project.js`)});`,
    `const { countHookMiss } = await import(${JSON.stringify(`${dist}hook-misses.js`)});`,
    'const project = checkActiveProject(process.argv[2]);',
    'process.stdout.write(JSON.stringify(project.ok ? countHookMiss(project.value) : project));',
  ].join('\n'));

  const run = spawnSync(limited, [process.execPath, script, p.root], { encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' });

  expect([run.status, run.signal, JSON.parse(run.stdout)]).toEqual([0, null, { ok: false, error: expect.anything() }]);
  expect(countNames()).toEqual([]);
});

it('does not wait for a lock that another process holds: a count takes none', async () => {
  const childPath = fileURLToPath(new URL('../../../tests/helpers/lock-child.ts', import.meta.url));
  const child = spawn(process.execPath, [childPath, 'hold-main'], {
    cwd: p.root, stdio: ['ignore', 'pipe', 'inherit'], timeout: 20_000, killSignal: 'SIGKILL',
  });
  const closed = new Promise<number | null>(done => child.once('close', done));
  await new Promise<void>((done, fail) => {
    child.stdout?.once('data', () => done());
    child.once('close', code => fail(new Error(`The lock holder ended with ${code}`)));
  });
  const startedMs = performance.now();

  const counted = countHookMiss(p);
  const tookMs = performance.now() - startedMs;

  writeFileSync(join(p.root, 'release-lock-fixture'), '');
  expect(await closed).toBe(0);
  expect(counted).toEqual(ok(undefined));
  expect(tookMs).toBeLessThan(2_000);
});

it('removes a count file, and is content with none', () => {
  expect(removeHookMisses(p)).toEqual(ok(undefined));
  seed(text(3));
  expect(removeHookMisses(p)).toEqual(ok(undefined));
  expect(readHookMisses(p)).toEqual(ok(undefined));
});
