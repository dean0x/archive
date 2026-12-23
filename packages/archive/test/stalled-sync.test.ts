import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { queueNames } from '../../../tests/helpers/worker-fixture.js';
import { hasConsentMark, writeConsentMark } from '../src/capture/consent.js';
import { readQueueItem } from '../src/capture/queue.js';
import { archivePath, storePath } from '../src/guards.js';
import { createCaptureHandler } from '../src/handlers.js';
import { checkActiveProject } from '../src/project.js';

// Each asynchronous `fsync` waits here until the test lets it go on.
const stalled = vi.hoisted(() => [] as (() => void)[]);
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof Fs>();
  const fsync = (fd: number, done: (cause: Error | null) => void): void => { stalled.push(() => actual.fsync(fd, done)); };
  return { ...actual, fsync, default: { ...actual, fsync } };
});

const ID = 'a'.repeat(32);
let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(() => {
  stalled.length = 0;
  rmSync(p.root, { recursive: true });
});

const release = (): void => { for (const go of stalled.splice(0)) go(); };

it('gives the item its name and starts the worker while the fsync of the item still waits', async () => {
  const folder = mkdtempSync(join(homedir(), 'entry-'));
  const entry = join(folder, 'bin.js');
  writeFileSync(entry, '');
  const seen: string[][] = [];
  const handle = createCaptureHandler({
    env: { [NAMES.claudeProjectDirEnv]: p.root }, entry,
    spawn: () => { seen.push(queueNames(p)); return ok(undefined); },
  });
  let answered = false;
  const pending = Promise.resolve(handle('SessionEnd', { hook_event_name: 'SessionEnd', session_id: SESSION, agent_id: null }, p, 100))
    .finally(() => { answered = true; });
  await vi.waitFor(() => expect(stalled).toHaveLength(1));

  const names = queueNames(p);
  expect(names).toHaveLength(1);
  expect(unwrap(readQueueItem(p, names[0] ?? ''))).toMatchObject({ event: 'SessionEnd', session_id: SESSION });
  expect(seen).toEqual([names]);
  expect(answered).toBe(false);

  release();
  expect(await pending).toEqual(ok({}));
});

it('publishes the complete session mark while its fsync still waits', async () => {
  const pending = writeConsentMark(p, SESSION, ID);
  await vi.waitFor(() => expect(stalled).toHaveLength(1));

  expect(hasConsentMark(p, SESSION, ID)).toBe(true);
  const marks = storePath(p, archivePath(NAMES.marksDir));
  expect(readdirSync(marks)).toEqual([SESSION]);
  expect(readFileSync(join(marks, SESSION), 'utf8')).toBe(`${ID}\n`);

  release();
  expect(await pending).toBe(true);
});
