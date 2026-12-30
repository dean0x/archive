import { existsSync, linkSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SCAN_INTERVAL_MS, clearWake, raiseWake, scanDueIn, waitForScan, wakeRaised } from '../src/agents/wake.js';
import { guardPath, storePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { repairAtStart } from '../src/store/repair.js';
import { WAKE_PATH } from '../src/store/paths.js';
import { publishCapture } from '../src/store/state.js';

/** Runs before the next open of the flag, as another process could. */
const before = vi.hoisted(() => ({ open: undefined as (() => void) | undefined }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const openSync: typeof actual.openSync = (path, flags, mode) => {
    const step = String(path).endsWith('/wake') ? before.open : undefined;
    if (step !== undefined) {
      before.open = undefined;
      step();
    }
    return actual.openSync(path, flags, mode);
  };
  return { ...actual, default: { ...actual, openSync }, openSync };
});

let p: ProjectRef;
let flag: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  unwrap(repairAtStart(p));
  flag = storePath(p, WAKE_PATH);
});
afterEach(() => {
  before.open = undefined;
  rmSync(p.root, { recursive: true, force: true });
});

describe('the wake flag', () => {
  it('is raised as an empty private file that the store guards know', () => {
    expect(wakeRaised(p)).toEqual(ok(false));

    expect(raiseWake(p)).toEqual(ok(undefined));

    expect([wakeRaised(p), readFileSync(flag, 'utf8'), statSync(flag).mode & 0o777]).toEqual([ok(true), '', 0o600]);
    expect(guardPath(p, WAKE_PATH, 'read').ok).toBe(true);
    expect(WAKE_PATH.endsWith(NAMES.wakeFlag)).toBe(true);
  });

  it('can be raised again and removed again', () => {
    unwrap(raiseWake(p));

    expect([raiseWake(p), clearWake(p), wakeRaised(p), clearWake(p)])
      .toEqual([ok(undefined), ok(undefined), ok(false), ok(undefined)]);
  });

  it('is raised when another process raises it at the same moment', () => {
    before.open = () => writeFileSync(flag, '', { mode: 0o600 });

    expect(raiseWake(p)).toEqual(ok(undefined));
    expect(wakeRaised(p)).toEqual(ok(true));
  });

  it.each([
    ['a symbolic link', (target: string) => symlinkSync(target, flag)],
    ['a hard link', (target: string) => linkSync(target, flag)],
  ])('is not followed when it is %s', (_name, link) => {
    const target = join(p.root, 'target');
    writeFileSync(target, 'kept', { mode: 0o600 });
    link(target);

    expect([raiseWake(p), wakeRaised(p), clearWake(p)])
      .toEqual([err('UNTRUSTED_FILE'), err('UNTRUSTED_FILE'), err('UNTRUSTED_FILE')]);
    expect([readFileSync(target, 'utf8'), existsSync(flag)]).toEqual(['kept', true]);
  });

  it('is loaded with no lock, no database, no reader and no scan', () => {
    const src = resolve(import.meta.dirname, '../src');
    const seen = new Set<string>();
    const queue = [join(src, 'agents/wake.ts')];
    for (let at = 0; at < queue.length && at < 500; at += 1) {
      // A type import loads nothing.
      for (const [, from] of readFileSync(queue[at] as string, 'utf8')
        .matchAll(/^(?:import|export) (?!type )[^;]*?'(\.[^']*)\.js';/gmu)) {
        const next = `${resolve(dirname(queue[at] as string), from as string)}.ts`;
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    expect(seen.size).toBeGreaterThan(3);
    expect([...seen].filter(file => /(?:lock|sqlite|readers|scan|codex)\.ts$|\/index\//u.test(file))).toEqual([]);
  });
});

describe('the time until a full scan is due', () => {
  const NOW = Date.parse('2026-12-29T12:00:00.000Z');
  const ago = (ms: number): string => new Date(NOW - ms).toISOString();

  it.each([
    ['no scan yet', null, 0],
    ['a stamp that is no time', 'soon', 0],
    ['a stamp in the future', ago(-1), 0],
    ['a scan one interval ago', ago(SCAN_INTERVAL_MS), 0],
    ['a scan 10 seconds ago', ago(10_000), 50_000],
    ['a scan at this moment', ago(0), 60_000],
  ])('counts %s', (_name, stamp, due) => {
    expect(scanDueIn(stamp, NOW)).toBe(due);
  });
});

describe('the wait of a search', () => {
  let clock: number;
  let sleeps: number;
  beforeEach(() => {
    clock = Date.parse('2026-12-29T12:00:00.000Z');
    sleeps = 0;
  });

  const wait = (lastScan: string | null, during: () => void = () => undefined) => waitForScan(p, {
    lastScan, now: () => clock,
    sleep: ms => {
      clock += ms;
      sleeps += 1;
      during();
      return Promise.resolve();
    },
  });
  const old = (): string => new Date(clock - SCAN_INTERVAL_MS - 1_000).toISOString();

  it('does not wait when the last scan is new', async () => {
    expect(await wait(new Date(clock - 30_000).toISOString())).toEqual(ok('fresh'));
    expect(sleeps).toBe(0);
  });

  it.each([['an old scan', true], ['no scan yet', false]])('ends at a new published value after %s', async (_name, stamped) => {
    unwrap(publishCapture(p, 1));
    const start = clock;

    const result = await wait(stamped ? old() : null, () => {
      if (sleeps === 3) unwrap(publishCapture(p, 2));
    });

    expect([result, clock - start < 500]).toEqual([ok('published'), true]);
  });

  it('ends after 500 ms with no new value', async () => {
    const start = clock;

    expect(await wait(old())).toEqual(ok('timeout'));
    expect(clock - start).toBe(500);
  });
});
