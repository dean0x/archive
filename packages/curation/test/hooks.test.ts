import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { ERROR_CODES, NAMES, err, ok } from '@internal/contract';
import type { HookEvent, ProjectRef, Result } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HINT_FILE, HINT_WINDOW_MS, INDEX_FILE, MARKER_FILE, MARKER_WINDOW_MS, encodeHint, encodeMarker } from '../src/core/hook-files.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord } from '../src/core/runner-record.js';
import { TRIGGER_GAP } from '../src/core/schedule.js';
import { CURATION_HOOK_BUDGET_MS, createCurationHandlers, startNoteJob } from '../src/shell/hooks.js';
import type { HookArchive, LaunchRequest } from '../src/shell/hooks.js';
import { archive } from '../src/shell/ports.js';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { closeAll, commitItems, openFixtureStore, put } from './fixtures/curation-store.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import { hookFs } from './fixtures/fs-spy.js';
import { LOADED_TEXT, T0, hookArchive as realArchive, makeRig as makeFixtureRig, setPublished, writeIndex } from './fixtures/hook-rig.js';
import type { Outcome, Rig, RigOptions } from './fixtures/hook-rig.js';
import type { Store } from '../src/shell/db.js';

useHomeTrap();

const hookArchive: HookArchive = realArchive;
const makeRig = (options: RigOptions = {}): Rig => makeFixtureRig({ archive: hookArchive, ...options });

const opened: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  closeAll(opened);
});

const hintPath = (rig: Rig): string => join(rig.project.curationDir, HINT_FILE);
const markerPath = (rig: Rig): string => join(rig.project.curationDir, MARKER_FILE);
const folder = (rig: Rig): readonly string[] => readdirSync(rig.project.curationDir).sort();
const hintOf = (rig: Rig): unknown => (existsSync(hintPath(rig)) ? JSON.parse(readFileSync(hintPath(rig), 'utf8')) : undefined);
const HOOK_EVENTS_ALL: readonly HookEvent[] = ['SessionStart', 'Stop', 'StopFailure', 'SubagentStop', 'PostCompact', 'SessionEnd'];

/** Archive functions that count their calls. */
function counting(): { readonly archive: HookArchive; readonly calls: string[] } {
  const calls: string[] = [];
  const wrapped: HookArchive = {
    countSkippedStart: p => { calls.push('countSkippedStart'); return realArchive.countSkippedStart(p); },
    currentCursor: p => { calls.push('currentCursor'); return realArchive.currentCursor(p); },
    guardPath: (p, rel, mode) => { calls.push('guardPath'); return realArchive.guardPath(p, rel, mode); },
    readAnchorSibling: (p, name) => { calls.push('readAnchorSibling'); return realArchive.readAnchorSibling(p, name); },
  };
  return { archive: wrapped, calls };
}

function writeHint(rig: Rig, startedMs: number, cursor: number): void {
  writeFileSync(hintPath(rig), Buffer.from(good(encodeHint({ startedMs, cursor }))), { mode: 0o600 });
}

function good<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

/**
 * Two hooks of one project. The second hook runs inside the first, after the first read the hint and before it
 * claims the start: the two hooks ran together and saw the same hint.
 */
function pair(): { readonly first: Rig; readonly second: Rig } {
  const project = createTestProject();
  const second = makeRig({ project });
  let nested = false;
  const first = makeRig({
    project,
    archive: {
      ...hookArchive,
      currentCursor: p => {
        if (!nested) {
          nested = true;
          second.call('SessionEnd');
        }
        return hookArchive.currentCursor(p);
      },
    },
  });
  return { first, second };
}

/** A project with a store folder, an index file and a published cursor. */
function ready(published = 0, over: Parameters<typeof makeRig>[0] = {}): Rig {
  const rig = makeRig(over);
  writeIndex(rig.project);
  setPublished(rig.project, published);
  return rig;
}

describe('the curation handler list', () => {
  it('holds one handler that answers at once, and one deadline of at most 60 ms', () => {
    const handlers = createCurationHandlers(makeRig().deps);

    expect(handlers).toHaveLength(1);
    expect(Object.isFrozen(handlers)).toBe(true);
    expect(CURATION_HOOK_BUDGET_MS).toBe(60);
  });

  it('answers events that curation does not serve with an empty result and no archive call', () => {
    const { archive: watched, calls } = counting();
    const rig = ready(9, { archive: watched });

    for (const event of ['StopFailure', 'SubagentStop'] as const) expect(rig.call(event)).toEqual(ok({}));

    expect(calls).toEqual([]);
    expect(rig.launches).toEqual([]);
  });
});

// ---- the worker start ----

describe('the worker start', () => {
  // TP-51
  describe('TP-51 starts the detached worker with the recursion guard, a safe folder and the root in one variable', () => {
    it('passes the guard, the allow list and the project root, and starts from a folder outside the project', () => {
      const rig = ready(0, {
        env: {
          PATH: '/usr/bin', HOME: '/home/synthetic', USER: 'synthetic', LANG: 'C', TMPDIR: '/tmp/synthetic', [NAMES.claudeConfigDirEnv]: '/cfg',
          SYNTHETIC_TOKEN: 'abc', ANTHROPIC_API_KEY: 'abc', [NAMES.projectRootEnv]: '/elsewhere',
        },
      });

      rig.call('SessionEnd');

      expect(rig.launches).toHaveLength(1);
      const [request] = rig.launches as [LaunchRequest];
      expect(request.env).toEqual({
        PATH: '/usr/bin', HOME: '/home/synthetic', USER: 'synthetic', LANG: 'C', TMPDIR: '/tmp/synthetic', [NAMES.claudeConfigDirEnv]: '/cfg',
        [NAMES.claudeProjectDirEnv]: rig.project.root, [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: rig.project.root,
      });
      expect(request.cwd.startsWith(rig.project.root)).toBe(false);
    });

    it.each(['/managed/consent.json', '', 'relative/consent.json'])('keeps the managed path for curation: %j', value => {
      const rig = ready(0, { env: { [NAMES.consentFileEnv]: value } });
      rig.call('SessionEnd');
      expect(rig.launches[0]?.env[NAMES.consentFileEnv]).toBe(value);
    });

    it('keeps the checkout folder of the hook when it is an absolute plain path, so that the worker finds its checkout', () => {
      const sub = join(emptyRoot(false), 'sub');
      const rig = ready(0, { env: { [NAMES.claudeProjectDirEnv]: sub } });

      rig.call('SessionStart', { source: 'resume' });

      expect(rig.launches[0]?.env[NAMES.claudeProjectDirEnv]).toBe(sub);
    });

    it.each(['relative/path', '/a/../b', '/a//b', '/bad\nname', ''])('replaces the checkout folder %j by the project root', value => {
      const rig = ready(0, { env: { [NAMES.claudeProjectDirEnv]: value } });

      rig.call('SessionEnd');

      expect(rig.launches[0]?.env[NAMES.claudeProjectDirEnv]).toBe(rig.project.root);
    });

    it('skips a folder that is inside the project or not absolute, and takes the first safe one', () => {
      const outside = emptyRoot(false);
      const rig = ready(0, { outside: ['relative', '/bad\nfolder', 'placeholder', outside] });
      const withInside = makeRig({ project: rig.project, outside: [rig.project.root, join(rig.project.root, 'sub'), outside] });

      withInside.call('SessionEnd');

      expect(withInside.launches[0]?.cwd).toBe(outside);
    });

    it('fails with no start and no hint when no folder outside the project is given', () => {
      const rig = ready(0, { outside: [] });
      const inside = makeRig({ project: rig.project, outside: [rig.project.root] });

      expect(rig.call('SessionEnd')).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });
      expect(inside.call('SessionEnd')).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });

      expect(rig.launches).toEqual([]);
      expect(inside.launches).toEqual([]);
      expect(existsSync(hintPath(rig))).toBe(false);
    });

    it('records the start in the hint file before it starts the worker', () => {
      const holder: { rig?: Rig } = {};
      let seen: unknown;
      const rig = ready(0, {
        launch: () => {
          seen = holder.rig === undefined ? undefined : hintOf(holder.rig);
          return ok(undefined);
        },
      });
      holder.rig = rig;

      rig.call('SessionEnd');

      expect(seen).toEqual({ v: 1, startedMs: T0, cursor: 0 });
    });

    it('returns the code of a launcher that fails, and keeps the hint, so that the next hook waits for the window', () => {
      const rig = ready(0, { launch: () => err('IO_ERROR') });

      expect(rig.call('SessionEnd')).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });

      expect(hintOf(rig)).toEqual({ v: 1, startedMs: T0, cursor: 0 });
    });
  });

  // TP-73
  describe('TP-73 starts a stop only at the cursor gap, and only outside the hint window', () => {
    it('does not start below the gap of five and writes no hint', () => {
      const rig = ready(TRIGGER_GAP - 1);

      expect(rig.call('Stop')).toEqual(ok({}));

      expect(rig.launches).toEqual([]);
      expect(existsSync(hintPath(rig))).toBe(false);
    });

    it('starts at the gap, and records the cursor of the start', () => {
      const rig = ready(TRIGGER_GAP);

      expect(rig.call('Stop')).toEqual(ok({}));

      expect(rig.launches).toHaveLength(1);
      expect(hintOf(rig)).toEqual({ v: 1, startedMs: T0, cursor: TRIGGER_GAP });
    });

    it('starts one worker per window: a second stop inside the window starts none, also at a large gap', () => {
      const rig = ready(TRIGGER_GAP);
      rig.call('Stop');
      setPublished(rig.project, 50);
      rig.time.wallMs = T0 + HINT_WINDOW_MS - 1;

      rig.call('Stop');

      expect(rig.launches).toHaveLength(1);
    });

    it('starts again in a new window when the cursor moved by the gap since the last start', () => {
      const rig = ready(TRIGGER_GAP);
      rig.call('Stop');
      rig.time.wallMs = T0 + HINT_WINDOW_MS;

      setPublished(rig.project, TRIGGER_GAP * 2 - 1);
      rig.call('Stop');
      expect(rig.launches).toHaveLength(1);

      setPublished(rig.project, TRIGGER_GAP * 2);
      rig.call('Stop');
      expect(rig.launches).toHaveLength(2);
      expect(hintOf(rig)).toEqual({ v: 1, startedMs: T0 + HINT_WINDOW_MS, cursor: TRIGGER_GAP * 2 });
    });

    it('does not let a hint from the far future hold the window shut', () => {
      const rig = ready(TRIGGER_GAP);
      writeHint(rig, T0 + 10 * HINT_WINDOW_MS, 0);

      rig.call('Stop');

      expect(rig.launches).toHaveLength(1);
    });

    it('treats a hint that does not parse as absent, and a start replaces it', () => {
      const rig = ready(TRIGGER_GAP);
      writeFileSync(hintPath(rig), '{"v":1,"startedMs":"x"}', { mode: 0o600 });

      expect(rig.call('Stop')).toEqual(ok({}));

      expect(rig.launches).toHaveLength(1);
      expect(hintOf(rig)).toEqual({ v: 1, startedMs: T0, cursor: TRIGGER_GAP });
    });

    it('refuses a hint file that other accounts can write, starts nothing and gives a code', () => {
      const rig = ready(TRIGGER_GAP);
      writeHint(rig, T0 - 10 * HINT_WINDOW_MS, 0);
      chmodSync(hintPath(rig), 0o666);

      expect(rig.call('Stop')).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });

      expect(rig.launches).toEqual([]);
    });

    it('gives a code and starts nothing when the cursor cannot be read', () => {
      const rig = ready(TRIGGER_GAP, { archive: { ...hookArchive, currentCursor: () => err('IO_ERROR') } });

      expect(rig.call('Stop')).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });

      expect(rig.launches).toEqual([]);
      expect(existsSync(hintPath(rig))).toBe(false);
    });
  });

  // TP-74
  describe('TP-74 starts a session start and a session end with no new capture, and a compact only with one', () => {
    it.each(['SessionStart', 'SessionEnd'] as const)('starts at a %s when nothing was captured', event => {
      const rig = ready(0);

      rig.call(event, { source: 'resume' });

      expect(rig.launches).toHaveLength(1);
    });

    it('starts at a session end when the cursor cannot be read, and records cursor zero', () => {
      const rig = ready(0, { archive: { ...hookArchive, currentCursor: () => err('IO_ERROR') } });

      expect(rig.call('SessionEnd')).toEqual(ok({}));

      expect(hintOf(rig)).toEqual({ v: 1, startedMs: T0, cursor: 0 });
    });

    it('does not start a compact when nothing was captured since the last start', () => {
      const rig = ready(0);

      rig.call('PostCompact');

      expect(rig.launches).toEqual([]);
    });

    it('starts a compact when the cursor moved past the cursor of the hint', () => {
      const rig = ready(1);

      rig.call('PostCompact');
      expect(rig.launches).toHaveLength(1);

      rig.time.wallMs = T0 + HINT_WINDOW_MS;
      rig.call('PostCompact');
      expect(rig.launches).toHaveLength(1);

      setPublished(rig.project, 2);
      rig.call('PostCompact');
      expect(rig.launches).toHaveLength(2);
    });

    it('does not start a compact inside the hint window, also with a new capture', () => {
      const rig = ready(1);
      rig.call('PostCompact');
      setPublished(rig.project, 9);

      rig.call('PostCompact');

      expect(rig.launches).toHaveLength(1);
    });
  });

  // TP-75
  describe('TP-75 starts one worker when two hooks run together', () => {
    it('lets the second hook start the worker and makes the first one lose, when no hint existed', () => {
      const { first, second } = pair();

      first.call('SessionEnd');

      expect(second.launches).toHaveLength(1);
      expect(first.launches).toEqual([]);
      expect(hintOf(first)).toEqual({ v: 1, startedMs: T0, cursor: 0 });
    });

    it('also makes the first hook lose when an old hint existed and the second one replaced it', () => {
      const { first, second } = pair();
      writeHint(first, T0 - 5 * HINT_WINDOW_MS, 0);

      first.call('SessionEnd');

      expect(second.launches).toHaveLength(1);
      expect(first.launches).toEqual([]);
      expect(folder(first).filter(name => name.endsWith('.tmp') && !name.startsWith(HINT_FILE))).toEqual([]);
    });

    it('leaves the hint of the winner and no other hint file', () => {
      const { first } = pair();

      first.call('SessionEnd');

      expect(folder(first).filter(name => name.startsWith(HINT_FILE) && name !== HINT_FILE)).toEqual([]);
      expect(hintOf(first)).toEqual({ v: 1, startedMs: T0, cursor: 0 });
    });
  });

  // TP-77
  describe('TP-77 lets a pending forget start the worker inside the hint window, at a bounded rate', () => {
    function markPending(rig: Rig): void {
      writeFileSync(markerPath(rig), Buffer.from(encodeMarker()), { mode: 0o600 });
    }

    it('starts inside the hint window when the marker exists and its own window has passed, and not without it', () => {
      const rig = ready(0);
      rig.call('SessionEnd');
      rig.time.wallMs = T0 + MARKER_WINDOW_MS;
      rig.call('SessionEnd');
      expect(rig.launches).toHaveLength(1);

      markPending(rig);
      rig.call('SessionEnd');

      expect(rig.launches).toHaveLength(2);
    });

    it('starts at most one worker in the marker window, however many events come while the marker stays', () => {
      const rig = ready(0);
      markPending(rig);

      for (let step = 0; step < 5; step += 1) {
        rig.time.wallMs = T0 + step * 1_000;
        rig.call('SessionEnd');
      }

      expect(rig.launches).toHaveLength(1);
    });

    it('starts a new worker for each marker window that passes while the marker stays', () => {
      const rig = ready(0);
      markPending(rig);

      for (let step = 0; step < 3; step += 1) {
        rig.time.wallMs = T0 + step * MARKER_WINDOW_MS;
        rig.call('SessionEnd');
      }

      expect(rig.launches).toHaveLength(3);
    });

    it('keeps the event rules: a stop below the gap still starts nothing', () => {
      const rig = ready(0);
      markPending(rig);

      rig.call('Stop');

      expect(rig.launches).toEqual([]);
    });

    it('gives no bypass for a marker that does not parse, or one that other accounts can write', () => {
      const rig = ready(0);
      rig.call('SessionEnd');
      rig.time.wallMs = T0 + 1_000;
      writeFileSync(markerPath(rig), '{"v":2}', { mode: 0o600 });
      rig.call('SessionEnd');
      rmSync(markerPath(rig));
      markPending(rig);
      chmodSync(markerPath(rig), 0o666);

      expect(rig.call('SessionEnd')).toEqual(ok({}));

      expect(rig.launches).toHaveLength(1);
    });

    it('starts one worker for two hooks that run together, also with the marker', () => {
      const { first, second } = pair();
      writeHint(first, T0 - MARKER_WINDOW_MS, 0);
      markPending(first);

      first.call('SessionEnd');

      expect(first.launches.length + second.launches.length).toBe(1);
    });
  });
});

// ---- no store, no receipt ----

describe('the hook path and the store', () => {
  // TP-88
  it('TP-88 opens no store file, writes no item-loaded row and no receipt, and changes no byte of the store', () => {
    const env = openFixtureStore(createTestProject(), opened);
    commitItems(env, [put('alpha', 'lesson', 'Line alpha')]);
    const rig = makeRig({ project: env });
    writeIndex(env);
    setPublished(env, 9);
    const before = readFileSync(env.dbPath);
    const opens: string[] = [];
    hookFs('openSync', args => { opens.push(String(args[0])); });

    for (const event of HOOK_EVENTS_ALL) rig.call(event, { source: 'startup' });
    for (const event of HOOK_EVENTS_ALL) rig.call(event, { source: 'startup' });

    expect(opens.filter(path => /curation\.db/u.test(path))).toEqual([]);
    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
    expect(folder(rig).filter(name => !name.startsWith('curation.db'))).toEqual([INDEX_FILE, HINT_FILE]);
  });
});

// ---- exits and the recursion guard ----

describe('what a hook gives back', () => {
  // TP-152
  it('TP-152 never throws and returns only a context for a loading session start, or a code of the contract', () => {
    const scenarios: readonly { readonly name: string; readonly make: () => Rig }[] = [
      { name: 'healthy', make: () => ready(9) },
      { name: 'untrusted index file', make: () => { const rig = ready(9); chmodSync(join(rig.project.curationDir, INDEX_FILE), 0o666); return rig; } },
      { name: 'failing launcher', make: () => ready(9, { launch: () => err('IO_ERROR') }) },
      { name: 'refusing guard', make: () => ready(9, { archive: { ...hookArchive, guardPath: () => err('UNTRUSTED_FILE') } }) },
      { name: 'unreadable cursor', make: () => ready(9, { archive: { ...hookArchive, currentCursor: () => err('IO_ERROR') } }) },
    ];
    for (const scenario of scenarios) {
      for (const event of HOOK_EVENTS_ALL) {
        for (const source of ['startup', 'resume']) {
          const outcome: Outcome = scenario.make().call(event, { source });
          const label = `${scenario.name} ${event} ${source}`;
          if (outcome.ok) {
            expect(Object.keys(outcome.value).every(key => key === 'additionalContext'), label).toBe(true);
            if (outcome.value.additionalContext !== undefined) {
              expect(event === 'SessionStart' && source === 'startup' && outcome.value.additionalContext === LOADED_TEXT, label).toBe(true);
            }
          } else {
            expect(ERROR_CODES, label).toContain(outcome.error.code);
          }
        }
      }
    }
  });

  // TP-153
  describe('TP-153 does nothing under the recursion guard', () => {
    it.each(['1', '0', ''])('gives no output, no archive call, no start and no write for a guard value %j', value => {
      const { archive: watched, calls } = counting();
      const rig = ready(9, { archive: watched, env: { [NAMES.internalEnv]: value } });
      const before = folder(rig);

      for (const event of HOOK_EVENTS_ALL) expect(rig.call(event, { source: 'startup' })).toEqual(ok({}));

      expect(calls).toEqual([]);
      expect(rig.launches).toEqual([]);
      expect(folder(rig)).toEqual(before);
    });
  });

  // TP-154
  describe('TP-154 gives no output and starts no worker when the project is not ready', () => {
    function expectQuiet(rig: Rig, event: HookEvent = 'SessionStart'): void {
      const before = readdirSync(rig.project.root).sort();
      expect(rig.call(event, { source: 'startup' })).toEqual(ok({}));
      expect(rig.launches).toEqual([]);
      expect(readdirSync(rig.project.root).sort()).toEqual(before);
    }

    it('does nothing for a project with no install record, and runs no project check', () => {
      const { archive: watched, calls } = counting();
      const rig = ready(9, { installed: false, archive: watched });

      expectQuiet(rig);

      // The two records of a runner, and nothing else.
      expect(calls).toEqual(['readAnchorSibling', 'readAnchorSibling']);
    });

    it('reads the second record only when the record of Claude Code is not there', () => {
      const { archive: watched, calls } = counting();
      const rig = ready(9, { archive: watched });

      rig.call('SessionStart', { source: 'startup' });

      expect(calls.filter(call => call === 'readAnchorSibling')).toHaveLength(1);
    });

    // What the second record holds is not the matter of a hook: the worker reads it.
    it.each([
      ['an open choice', encodeRunnerRecord({ kind: 'open', names: ['claude-code', 'codex'] })],
      ['a damaged text', new TextEncoder().encode('{')],
    ])('starts the worker for a project whose only record is the second one, with %s', (_name, bytes) => {
      const rig = ready(9, { installed: false });
      unwrap(archive.writeAnchorSibling(rig.project.project, RUNNER_RECORD_NAME, bytes));

      expect(rig.call('SessionStart', { source: 'startup' }).ok).toBe(true);

      expect(rig.launches).toHaveLength(1);
    });

    it('does nothing for a project with no curation folder', () => {
      const rig = makeRig({ store: false });

      expectQuiet(rig);
      expectQuiet(rig, 'Stop');
    });
  });

  // TP-155
  describe('TP-155 does nothing for a project with no git anchor', () => {
    it('gives no output, runs no project check, starts nothing and writes nothing', () => {
      const { archive: watched, calls } = counting();
      const rig = ready(9, { archive: watched });
      rmSync(join(rig.project.root, NAMES.gitDir, NAMES.anchor));
      const before = folder(rig);

      for (const event of HOOK_EVENTS_ALL) expect(rig.call(event, { source: 'startup' })).toEqual(ok({}));

      expect(calls.filter(name => name !== 'readAnchorSibling')).toEqual([]);
      expect(rig.launches).toEqual([]);
      expect(folder(rig)).toEqual(before);
    });

    it('gives no output for a folder that is not a git checkout', () => {
      const rig = ready(9);
      const plain: ProjectRef = { ...rig.project.project, root: emptyRoot(false) };

      expect(rig.call('SessionStart', { source: 'startup', p: plain })).toEqual(ok({}));
      expect(rig.launches).toEqual([]);
    });
  });
});

// ---- the deadline ----

describe('the deadline of one hook', () => {
  /** An archive whose calls take time on the monotonic clock of the rig. */
  function slow(rig: () => Rig, costs: Partial<Record<keyof HookArchive, number>>, paths?: string[]): HookArchive {
    const spend = (name: keyof HookArchive): void => { rig().time.monoMs += costs[name] ?? 0; };
    return {
      countSkippedStart: p => { spend('countSkippedStart'); return hookArchive.countSkippedStart(p); },
      currentCursor: p => { spend('currentCursor'); return hookArchive.currentCursor(p); },
      guardPath: (p, rel, mode) => {
        paths?.push(rel);
        spend('guardPath');
        return hookArchive.guardPath(p, rel, mode);
      },
      readAnchorSibling: (p, name) => { spend('readAnchorSibling'); return hookArchive.readAnchorSibling(p, name); },
    };
  }

  function timed(costs: Partial<Record<keyof HookArchive, number>>, paths?: string[]): Rig {
    const holder: { rig?: Rig } = {};
    const project = createTestProject();
    const rig = makeRig({ project, archive: slow(() => holder.rig as Rig, costs, paths) });
    holder.rig = rig;
    writeIndex(project);
    setPublished(project, 9);
    return rig;
  }

  // TP-156
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('TP-156 does nothing, with no archive call, for a budget of %s', budget => {
    const { archive: watched, calls } = counting();
    const rig = ready(9, { archive: watched });

    expect(rig.call('SessionStart', { source: 'startup', budgetMs: budget })).toEqual(ok({}));

    expect(calls).toEqual([]);
    expect(rig.launches).toEqual([]);
  });

  // TP-156
  it('TP-156 does the whole work when the record read leaves time, and only loads the notes when it uses all of it', () => {
    const inTime = timed({ readAnchorSibling: CURATION_HOOK_BUDGET_MS - 1 });
    expect(inTime.call('SessionStart', { source: 'startup' })).toEqual(ok({ additionalContext: LOADED_TEXT }));
    expect(inTime.launches).toHaveLength(1);

    const paths: string[] = [];
    const late = timed({ readAnchorSibling: CURATION_HOOK_BUDGET_MS }, paths);
    expect(late.call('SessionStart', { source: 'startup' })).toEqual(ok({ additionalContext: LOADED_TEXT }));
    expect(paths.filter(path => path.endsWith(HINT_FILE) || path.endsWith(MARKER_FILE))).toEqual([]);
    expect(late.launches).toEqual([]);
    expect(existsSync(hintPath(late))).toBe(false);
  });

  // TP-156
  it('TP-156 takes the smaller of 60 ms and the budget of the caller', () => {
    const rig = timed({ readAnchorSibling: 25 });

    expect(rig.call('SessionStart', { source: 'startup', budgetMs: 20 })).toEqual(ok({ additionalContext: LOADED_TEXT }));
    expect(rig.launches).toEqual([]);

    expect(rig.call('SessionStart', { source: 'startup', budgetMs: 30 })).toEqual(ok({ additionalContext: LOADED_TEXT }));
    expect(rig.launches).toHaveLength(1);
  });

  // TP-156
  it('TP-156 counts the record read, the load and the hint reads in one deadline: a slow load skips the start but keeps the text', () => {
    const holder: { rig?: Rig } = {};
    const rig = makeRig({
      archive: {
        ...hookArchive,
        guardPath: (p, rel, mode) => {
          if (rel.endsWith(INDEX_FILE) && holder.rig !== undefined) holder.rig.time.monoMs += 100;
          return hookArchive.guardPath(p, rel, mode);
        },
      },
    });
    holder.rig = rig;
    writeIndex(rig.project);
    setPublished(rig.project, 9);

    expect(rig.call('SessionStart', { source: 'startup' })).toEqual(ok({ additionalContext: LOADED_TEXT }));

    expect(rig.launches).toEqual([]);
    expect(existsSync(hintPath(rig))).toBe(false);
  });

  // TP-156
  it('TP-156 skips the cursor read and the start when the hint read used the deadline', () => {
    const { archive: watched, calls } = counting();
    const holder: { rig?: Rig } = {};
    const rig = makeRig({
      archive: {
        ...watched,
        guardPath: (p, rel, mode) => {
          if (rel.endsWith(HINT_FILE) && holder.rig !== undefined) holder.rig.time.monoMs += 100;
          return watched.guardPath(p, rel, mode);
        },
      },
    });
    holder.rig = rig;
    setPublished(rig.project, 9);

    expect(rig.call('Stop')).toEqual(ok({}));

    expect(calls).not.toContain('currentCursor');
    expect(rig.launches).toEqual([]);
  });

  // TP-156
  it('TP-156 starts no timer, no sleep and no wait', () => {
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const rig = ready(9);

    for (const event of HOOK_EVENTS_ALL) rig.call(event, { source: 'startup' });

    expect(timer).not.toHaveBeenCalled();
  });
});

// ---- permissions ----

describe('the files that a hook writes', () => {
  // TP-158
  it('TP-158 makes the hint file private under any umask, and leaves the umask of the process as it was', () => {
    const rig = ready(9);
    const previous = process.umask(0);
    try {
      rig.call('SessionEnd');
      expect(process.umask()).toBe(0);
    } finally {
      process.umask(previous);
    }

    expect(statSync(hintPath(rig)).mode & 0o777).toBe(0o600);
    expect(folder(rig)).toEqual([INDEX_FILE, HINT_FILE]);
  });

  // TP-158
  it('TP-158 trusts the ProjectRef of the cli, runs no project check of its own, and calls only the listed archive functions', () => {
    const { archive: watched, calls } = counting();
    const rig = ready(9, { archive: watched });

    rig.call('SessionStart', { source: 'startup' });

    // A hook that is in time does not call the count of the skipped starts.
    expect(new Set(calls)).toEqual(new Set(['readAnchorSibling', 'guardPath', 'currentCursor']));
    expect(Object.keys(hookArchive).sort()).toEqual(['countSkippedStart', 'currentCursor', 'guardPath', 'readAnchorSibling']);
    expect(Object.keys(hookArchive).every(name => name in archive)).toBe(true);
  });
});

// ---- timing ----

function percentile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
}

describe('the time of the curation handler', () => {
  const STRICT = process.env.CURATION_PERF_STRICT === '1';
  const RUNS = STRICT ? 200 : 30;
  const HANG_BOUND_MS = 500;
  const STRICT_P95_MS = 60;

  /** Time only `call`. The `prepare` step of each run is outside the timing. */
  function measure(label: string, prepare: () => void, call: () => void): void {
    for (let warm = 0; warm < 5; warm += 1) {
      prepare();
      call();
    }
    const times: number[] = [];
    for (let index = 0; index < RUNS; index += 1) {
      prepare();
      const start = performance.now();
      call();
      times.push(performance.now() - start);
    }
    const sorted = [...times].sort((a, b) => a - b);
    const p50 = percentile(sorted, 0.5);
    const p95 = percentile(sorted, 0.95);
    console.info(`curation hook ${label}: runs=${RUNS} p50=${p50.toFixed(1)} ms p95=${p95.toFixed(1)} max=${(sorted.at(-1) ?? 0).toFixed(1)} ms`);
    expect(sorted.at(-1) ?? 0, `${label} max`).toBeLessThan(HANG_BOUND_MS);
    if (STRICT) expect(p95, `${label} p95`).toBeLessThan(STRICT_P95_MS);
  }

  // TP-46
  it('TP-46 measures the load of the index on a warm cache and keeps it far from a hang', () => {
    const rig = ready(0, { archive: realArchive });
    rig.call('SessionEnd');
    measure('load', () => undefined, () => {
      expect(rig.call('SessionStart', { source: 'startup' })).toEqual(ok({ additionalContext: LOADED_TEXT }));
    });
  });

  // TP-46
  it('TP-46 measures the start of the worker on a warm cache and keeps it far from a hang', () => {
    const rig = ready(0, { archive: realArchive });
    let published = 0;
    measure('trigger', () => {
      published += TRIGGER_GAP;
      setPublished(rig.project, published);
      rig.time.wallMs += HINT_WINDOW_MS;
    }, () => {
      const before = rig.launches.length;
      expect(rig.call('Stop')).toEqual(ok({}));
      expect(rig.launches.length).toBe(before + 1);
    });
  });
});

describe('the start of the note job by the server of another agent', () => {
  it.each(['SessionStart', 'SessionEnd'] as const)('starts the worker as the hook of a %s does, and loads no note', event => {
    const rig = makeRig();
    writeIndex(rig.project);
    const opens: unknown[] = [];
    hookFs('openSync', args => { if (args[0] === join(rig.project.curationDir, INDEX_FILE)) opens.push(args[0]); });

    expect(startNoteJob(event, rig.project.project, rig.deps)).toEqual(ok(undefined));

    expect(rig.launches).toHaveLength(1);
    expect(rig.launches[0]?.env).toMatchObject({ [NAMES.internalEnv]: '1' });
    expect(hintOf(rig)).toMatchObject({ startedMs: T0 });
    expect(opens).toEqual([]);
  });

  it('starts at most one worker in the hint window', () => {
    const rig = makeRig();

    startNoteJob('SessionStart', rig.project.project, rig.deps);
    startNoteJob('SessionEnd', rig.project.project, rig.deps);

    expect(rig.launches).toHaveLength(1);
  });

  it.each([
    ['a process with the recursion guard', { env: { [NAMES.internalEnv]: '1' } }],
    ['a project with no install record', { installed: false }],
    ['a project with no curation folder', { store: false }],
  ] as const)('starts and writes nothing for %s', (_name, options) => {
    const rig = makeRig(options);

    expect(startNoteJob('SessionStart', rig.project.project, rig.deps)).toEqual(ok(undefined));

    expect(rig.launches).toEqual([]);
    expect(existsSync(hintPath(rig))).toBe(false);
  });
});
