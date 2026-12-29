import { fileURLToPath } from 'node:url';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import * as loadedEntry from '../src/index.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';

useHomeTrap();

const SESSION = 'a1b2c3d4-e5f6-4a78-8b9c-0d1e2f3a4b5c';

type Entry = typeof loadedEntry;

const steps = (entry: Entry, p: ProjectRef) => [
  entry.install(p), entry.uninstall(p), entry.purge.purge(p), entry.forget.prepare(p, [SESSION]),
  entry.forget.complete(p, 'token', { ok: true }), entry.forget.match(p, /x/u, 100),
];

// This group runs first and keeps the module registry: the lifecycle that it loads must share the archive module with
// the project of the test, because the archive refuses a project that its own copy did not check.
describe('the light entry with the lifecycle loaded', () => {
  it('runs the real lifecycle after a load, which a second call repeats at no cost', async () => {
    const { project } = createTestProject();

    expect(await loadedEntry.loadCuration()).toEqual(ok(undefined));
    expect(await loadedEntry.loadCuration()).toEqual(ok(undefined));
    // A project with no store has no data to purge, and a forget finds nothing to prepare.
    expect(loadedEntry.purge.purge(project)).toEqual(ok(undefined));
    expect(loadedEntry.forget.prepare(project, [SESSION])).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(loadedEntry.forget.match(project, /x/u, 1_000)).toEqual(ok({ hits: [], complete: true }));
  });

  it('runs the doctor of the lifecycle for the project', async () => {
    const { project } = createTestProject();

    expect(await loadedEntry.doctor(project)).toMatchObject({ ok: true, value: { anchor: 'present', store: { state: 'absent' } } });
  });

  it('runs a curation subcommand through the command runner', async () => {
    const { root } = createTestProject();

    expect(await loadedEntry.runCurationCommand(['status'], { cwd: root })).toEqual({
      exitCode: 0, stdout: ['curation: not installed'], stderr: [],
    });
  });

  it('runs the worker command, which resolves with no value when the checkout is not named', async () => {
    const saved = process.env[NAMES.claudeProjectDirEnv];
    delete process.env[NAMES.claudeProjectDirEnv];
    try {
      await expect(loadedEntry.runCurationWorker()).resolves.toBeUndefined();
    } finally {
      if (saved !== undefined) process.env[NAMES.claudeProjectDirEnv] = saved;
    }
  });
});

describe('the light entry before the lifecycle is loaded', () => {
  afterEach(() => {
    vi.doUnmock('../src/shell/lifecycle.js');
    vi.doUnmock('../src/shell/notes.js');
    vi.resetModules();
  });

  /** A new copy of the light entry, so that a test starts with the lifecycle not loaded. The project that it gets is never used. */
  async function freshEntry(): Promise<Entry> {
    vi.resetModules();
    return import('../src/index.js');
  }

  it('answers INTERNAL from every synchronous slot', async () => {
    const entry = await freshEntry();

    expect(steps(entry, createTestProject().project)).toEqual(Array.from({ length: 6 }, () => err('INTERNAL')));
  });

  it('turns a failed load into INTERNAL for every slot, the doctor included, and never throws', async () => {
    vi.doMock('../src/shell/lifecycle.js', () => { throw new Error('the module cannot load'); });
    const entry = await freshEntry();
    const { project } = createTestProject();

    expect(await entry.loadCuration()).toEqual(err('INTERNAL'));
    expect(await entry.doctor(project)).toEqual(err('INTERNAL'));
    expect(steps(entry, project)).toEqual(Array.from({ length: 6 }, () => err('INTERNAL')));
  });

  it('turns a failure while the notes are read into INTERNAL', async () => {
    vi.doMock('../src/shell/notes.js', () => ({ runNotes: () => Promise.reject(new Error('the read failed')) }));
    const entry = await freshEntry();

    expect(await entry.runNotesCommand([], { cwd: '/', env: {} })).toEqual(err('INTERNAL'));
  });

  it('imports without access to host arguments or a worker start', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/import-entry.mjs', import.meta.url));
    const result = spawnWithStdin(process.execPath, ['--no-experimental-sqlite', fixture], { input: '' });

    expect(result).toMatchObject({ kind: 'clean', stdout: '', stderr: '' });
  });

  it('gives the caller one frozen hook handler list', async () => {
    const entry = await freshEntry();
    const handlers = entry.createHandlers({ entry: '/bin/host.js' });

    expect(handlers).toEqual([expect.any(Function)]);
    expect(Object.isFrozen(handlers)).toBe(true);
  });
});
