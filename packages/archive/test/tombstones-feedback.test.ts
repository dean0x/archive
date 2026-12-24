import fs, { appendFileSync, existsSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import sqlite from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { appendFeedback, checkActiveProject as checkPackagedProject } from '@internal/archive';
import { NAMES, err, ok, parseFeedbackEvent } from '@internal/contract';
import type { FeedbackInput, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { fixtureState, writeFixtureState } from '../../../tests/helpers/record-fixture.js';
import { spawnReadyChild } from '../../../tests/helpers/spawn.js';
import { readConsent } from '../src/capture/consent.js';
import * as fsx from '../src/fsx.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { createRedactionRunner } from '../src/redact/runner.js';
import { createFeedbackWriter } from '../src/store/feedback.js';
import { FEEDBACK_PATH } from '../src/store/paths.js';
import { readState } from '../src/store/state.js';
import { RULE_SAMPLES } from './fixtures/rule-samples.js';

const entry = new URL('../dist/redact/worker-entry.js', import.meta.url);
const input: FeedbackInput = { kind: 'item_applied', item_id: 'fixture:1', session_id: null, citation: null, note: 'ok' };
let p: ProjectRef;
let log: string;

beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  log = join(p.root, FEEDBACK_PATH);
  unwrap(writeFixtureState(p, fixtureState({ gen_record: 8 })));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(p.root, { recursive: true });
});

function writer(worker: string | URL = entry) {
  return createFeedbackWriter(() => createRedactionRunner(worker));
}

function storedFeedback() {
  return readFileSync(log, 'utf8').trimEnd().split('\n').map(line => unwrap(parseFeedbackEvent(JSON.parse(line))));
}

it('refuses a note when consent changes after its redaction', async () => {
  const project = unwrap(checkActiveProject(initializedRoot(true)));
  try {
    unwrap(writeFixtureState(project, fixtureState()));
    const path = join(project.root, 'fixture-consent.json');
    const allow = (id: string, state = 'on') => writeFileSync(path, JSON.stringify({
      v: 1, all: true, bundle: '1.0.0', projects: { [join(project.root, NAMES.gitDir)]: { id, state, at: '2000-01-01T00:00:00.000Z' } },
    }), { mode: 0o600 });
    allow('a'.repeat(32));
    const append = createFeedbackWriter(() => ({
      redact: async () => ok({ text: 'safe note', redactions: 0, truncated: false }),
      close: () => { allow('a'.repeat(32), 'off'); allow('b'.repeat(32)); },
    }));
    const consent = readConsent(project, path);
    expect(consent?.id).toBe('a'.repeat(32));
    expect(await append(project, input, consent?.isCurrent)).toEqual(err('NOT_ACTIVE'));
    expect(existsSync(join(project.root, FEEDBACK_PATH))).toBe(false);
  } finally {
    rmSync(project.root, { recursive: true });
  }
});

it('rejects bad feedback before it can open a lock', async () => {
  const append = writer();
  for (const change of [{ item_id: 'a b' }, { item_id: 'x'.repeat(201) }, { note: 'x'.repeat(501) }, { citation: '../x' }]) {
    expect(await append(p, { ...input, ...change })).toEqual(err('BAD_INPUT'));
  }
  expect(existsSync(join(p.root, archivePath(NAMES.lock)))).toBe(false);
});

it.each([NAMES.lock, `${NAMES.lock}${NAMES.journalSuffix}`, NAMES.state, NAMES.queueDir])(
  'refuses feedback without opening archive files or changing bytes when %s fails its guard', async name => {
    const dir = join(p.root, archivePath(''));
    const path = join(dir, name);
    const target = join(p.root, NAMES.dataDir, NAMES.project);
    rmSync(path, { force: true });
    symlinkSync(target, path);
    const snapshot = () => readdirSync(dir).sort().map(entry => {
      const item = join(dir, entry);
      return [entry, item === path ? readlinkSync(item) : readFileSync(item)];
    });
    const projectBefore = readFileSync(target);
    const before = snapshot();
    const packaged = unwrap(checkPackagedProject(p.root));
    const open = vi.spyOn(fs, 'openSync');
    // The constructor binding cannot be replaced, and every opened connection is closed, so a close spy sees any connection.
    const connect = vi.spyOn(sqlite.DatabaseSync.prototype, 'close');
    syncBuiltinESMExports();
    try {
      expect(await appendFeedback(packaged, input)).toEqual(err('UNTRUSTED_FILE'));
      expect(connect).not.toHaveBeenCalled();
      const projectOpens = open.mock.calls.map(([file]) => file).filter(file =>
        typeof file === 'string' && file.startsWith(`${p.root}/`));
      expect(projectOpens).toEqual([target]);
    } finally {
      connect.mockRestore();
      open.mockRestore();
      syncBuiltinESMExports();
    }
    expect(snapshot()).toEqual(before);
    expect(readFileSync(target)).toEqual(projectBefore);
  },
);

it('redacts a runner-only rule and replaces a partial last line with the next id', async () => {
  const sample = RULE_SAMPLES['1password-service-account-token'];
  if (sample === undefined) return expect.unreachable();
  const packaged = unwrap(checkPackagedProject(p.root));
  const start = Date.now();
  expect(await appendFeedback(packaged, { ...input, note: sample.text })).toEqual(ok({ id: 'fb-1' }));
  appendFileSync(log, '{"id":"fb-2"');
  expect(await appendFeedback(packaged, input)).toEqual(ok({ id: 'fb-2' }));

  const stored = storedFeedback();
  expect(stored.map(event => event.id)).toEqual(['fb-1', 'fb-2']);
  expect(stored[0]?.note).toMatch(/\[REDACTED:[^\]]+\]/u);
  expect(stored[0]?.note).not.toContain(sample.text.slice(...sample.span));
  expect(Date.parse(stored[1]?.ts ?? '')).toBeGreaterThanOrEqual(start);
  expect(statSync(log).mode & 0o777).toBe(0o600);
  expect(readState(p)).toEqual(ok(fixtureState({ gen_record: 8, gen_feedback: 2 })));
  expect(existsSync(join(p.root, archivePath(NAMES.queueDir)))).toBe(false);
});

function largeLog(): number {
  const count = 2_000;
  const note = 'x'.repeat(500);
  const ts = '2026-12-14T00:00:00Z';
  const lines = Array.from({ length: count }, (_, i) => JSON.stringify({ ...input, note, ts, id: `fb-${i + 1}` }));
  writeFileSync(log, `${lines.join('\n')}\n`, { mode: 0o600 });
  unwrap(writeFixtureState(p, fixtureState({ gen_feedback: count })));
  return count;
}

it('assigns the next id after a large valid log and an incomplete tail', async () => {
  const count = largeLog();
  appendFileSync(log, '{');
  expect(await writer()(p, input)).toEqual(ok({ id: `fb-${count + 1}` }));
  expect(storedFeedback()).toHaveLength(count + 1);
});

it('refuses to use a stale count if the log changes before the lock', async () => {
  const count = largeLog();
  const inspect = fsx.inspectPrivate;
  let changed = false;
  vi.spyOn(fsx, 'inspectPrivate').mockImplementation((path, kind, stat) => {
    if (!changed && path === log && existsSync(join(p.root, archivePath(NAMES.lock)))) {
      changed = true;
      appendFileSync(log, '{');
    }
    return inspect(path, kind, stat);
  });
  expect(await writer()(p, input)).toEqual(err('LOCK_BUSY'));
  expect(unwrap(readState(p)).gen_feedback).toBe(count);
  expect(readFileSync(log, 'utf8').endsWith('{')).toBe(true);
});

it('refuses a complete out-of-order feedback record before any repair', async () => {
  const line = JSON.stringify({ ...input, id: 'fb-2', ts: '2026-12-14T00:00:00Z' });
  const body = `${line}\n{`;
  writeFileSync(log, body, { mode: 0o600 });
  expect(await writer()(p, input)).toEqual(err('IO_ERROR'));
  expect(readFileSync(log, 'utf8')).toBe(body);
  expect(unwrap(readState(p)).gen_feedback).toBe(0);
});

it('raises the feedback generation before an append that fails', async () => {
  let generation: number | undefined;
  vi.spyOn(fsx, 'appendPrivate').mockImplementation(() => {
    generation = unwrap(readState(p)).gen_feedback;
    return err('IO_ERROR');
  });
  expect(await writer()(p, input)).toEqual(err('IO_ERROR'));
  expect(generation).toBe(1);
  expect(existsSync(log)).toBe(false);
});

it('stores the drop marker on a worker time-out', async () => {
  const worker = join(p.root, 'wait.mjs');
  writeFileSync(worker, `
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4_000));
  `);
  expect(await writer(worker)(p, input)).toEqual(ok({ id: 'fb-1' }));
  expect(storedFeedback()[0]?.note).toBe('[DROPPED:redaction-error]');
});

const waitsAfter = [
  { scan: 'a normal scan', code: undefined },
  ...(process.platform === 'darwin' ? [{ scan: 'a directory read that fails the entry stat', code: 'EBADF' }] : []),
];

// The lock wait test fails on a hang above this limit. The holder cap (12 s) and the child kill (15 s) are above it.
const HANG_LIMIT_MS = 8_000;
const CHILD_KILL_MS = 15_000;

// Each BEGIN EXCLUSIVE is one lock wait. Record the busy timeout of the connection that runs it.
// The constructor binding of node:sqlite cannot be replaced (node:module does not sync it), so spy on the shared prototype.
function recordExclusiveWaits(): unknown[] {
  const waits: unknown[] = [];
  const exec = sqlite.DatabaseSync.prototype.exec;
  vi.spyOn(sqlite.DatabaseSync.prototype, 'exec').mockImplementation(function (this: InstanceType<typeof sqlite.DatabaseSync>, sql: string) {
    if (sql === 'BEGIN EXCLUSIVE') waits.push(this.prepare('PRAGMA busy_timeout').get()?.timeout);
    return exec.call(this, sql);
  });
  return waits;
}

it.each(waitsAfter)('waits at most two seconds on the main lock after $scan', async ({ code }) => {
  const childPath = fileURLToPath(new URL('../../../tests/helpers/lock-child.ts', import.meta.url));
  const holder = spawnReadyChild(process.execPath, [childPath, 'hold-main'], 'acquired\n', p.root, CHILD_KILL_MS);
  expect(await holder.ready).toBe(true);
  const read = fs.Dir.prototype.readSync;
  let dirRead = false;
  if (code !== undefined) {
    vi.spyOn(fs.Dir.prototype, 'readSync').mockImplementation(function (this: fs.Dir) {
      if (this.path === '/dev/fd') {
        dirRead = true;
        throw Object.assign(new Error('fixture directory read error'), { code });
      }
      return read.call(this);
    });
  }
  let start = Number.NaN;
  const append = createFeedbackWriter(() => {
    const runner = createRedactionRunner(entry);
    return { redact: runner.redact, close: () => { runner.close(); start = performance.now(); } };
  });
  const waits = recordExclusiveWaits();
  const result = await append(p, input);
  const elapsed = performance.now() - start;
  writeFileSync(join(p.root, 'release-lock-fixture'), '');
  expect(await holder.exit).toBe(0);
  expect(dirRead).toBe(false);
  expect(result).toEqual(err('LOCK_BUSY'));
  // One wait with the two second busy timeout. A second open or a longer timeout fails here, not in the timing check.
  expect(waits).toEqual([2_000]);
  expect(elapsed, `waited ${Math.round(elapsed)} ms`).toBeGreaterThan(1_950);
  // Elapsed time on a loaded runner is noise. This bound only catches a hang.
  expect(elapsed, `waited ${Math.round(elapsed)} ms`).toBeLessThan(HANG_LIMIT_MS);
  expect(readState(p)).toEqual(ok(fixtureState({ gen_record: 8 })));
  expect(existsSync(log)).toBe(false);
});

it('keeps a descriptor listing I/O fault distinct from lock contention', async () => {
  const read = fs.readdirSync;
  const path = process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd';
  const list = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, ...rest: never[]) => {
    if (target === path) throw Object.assign(new Error('fixture directory read error'), { code: 'EIO' });
    return read(target, ...rest);
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();
  try {
    expect(await writer()(p, input)).toEqual(err('IO_ERROR'));
  } finally {
    list.mockRestore();
    syncBuiltinESMExports();
  }
  expect(readState(p)).toEqual(ok(fixtureState({ gen_record: 8 })));
  expect(existsSync(log)).toBe(false);
});
