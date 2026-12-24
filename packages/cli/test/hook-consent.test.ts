import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_EVENTS, NAMES } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { expect, it } from 'vitest';
import { initializedRoot, PROJECT_ID, unwrap } from '../../../tests/helpers/archive-project.js';
import { slowFsyncSync, stallFsync } from '../../../tests/helpers/built-bin.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { HINT_FILE, INDEX_FILE, encodeHint } from '../../curation/src/core/hook-files.js';
import { CONTEXT_FRAME } from '../../curation/src/core/render.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const clean = { kind: 'clean', status: 0, stdout: '', stderr: '' };

useFakeClaude();

function setup(managed: boolean) {
  const root = initializedRoot(true);
  const store = join(root, NAMES.dataDir);
  const archive = join(store, NAMES.archiveDir);
  const marker = join(store, NAMES.project);
  const path = join(root, 'fixture-consent.json');
  writeFileSync(path, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
    [join(root, NAMES.gitDir)]: { state: 'on', id: 'a'.repeat(32), at: '2000-01-01T00:00:00.000Z' },
  } }), { mode: 0o600 });
  const env = { ...process.env, [NAMES.claudeProjectDirEnv]: root, [NAMES.consentFileEnv]: managed ? path : undefined };
  return { store, archive, marker, env };
}

function hook(event: HookEvent, env: NodeJS.ProcessEnv, source?: string, nodeArgs: readonly string[] = []) {
  const input = JSON.stringify({ hook_event_name: event, session_id: PROJECT_ID, source });
  return spawnWithStdin(process.execPath, ['--no-experimental-sqlite', ...nodeArgs, bin, 'hook', event], { input, env });
}

it.each(HOOK_EVENTS)('queues no work on an unmarked managed %s', event => {
  const { archive, env } = setup(true);
  const result = hook(event, env, 'fork');
  expect(result).toMatchObject(event === 'SessionStart' ? { ...clean, stdout: expect.stringContaining('recall search') } : clean);
  expect(existsSync(join(archive, NAMES.queueDir))).toBe(false);
});

it.each(['old', 'broken', 'unreadable'])('ignores a %s consent mark', kind => {
  const { archive, env } = setup(true);
  const marks = join(archive, NAMES.marksDir);
  mkdirSync(marks, { mode: 0o700 });
  writeFileSync(join(marks, PROJECT_ID), kind === 'broken' ? 'broken' : `${'b'.repeat(32)}\n`, { mode: kind === 'unreadable' ? 0o644 : 0o600 });
  expect(hook('Stop', env)).toMatchObject(clean);
  expect(existsSync(join(archive, NAMES.queueDir))).toBe(false);
});

it('does not queue or start either worker from stand-alone hooks on a managed store', () => {
  const { archive, env, marker, store } = setup(false);
  writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker, 'utf8')), managed: true }));
  expect(hook('SessionStart', env, 'startup')).toMatchObject(clean);
  expect(existsSync(join(archive, NAMES.queueDir))).toBe(false);
  expect(existsSync(join(store, NAMES.curationDir, HINT_FILE))).toBe(false);
});

it.each([false, true])('stops hooks and workers with a bad project record (managed: %j)', managed => {
  const { archive, env, marker } = setup(managed);
  for (const [bytes, mode] of [['not JSON', 0o600], ['{"schema":', 0o600], ['', 0o600], ['{}', 0o000]] as const) {
    chmodSync(marker, 0o600);
    writeFileSync(marker, bytes);
    chmodSync(marker, mode);
    expect(hook('Stop', env)).toMatchObject(clean);
    for (const command of [NAMES.captureWorkerCommand, NAMES.curationWorkerCommand]) {
      const workerEnv = { ...env, [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: env[NAMES.claudeProjectDirEnv] };
      const worker = spawnWithStdin(process.execPath, ['--disable-warning=ExperimentalWarning', bin, command], { input: '', env: workerEnv });
      expect(worker).toMatchObject(clean);
    }
    expect(existsSync(join(archive, NAMES.queueDir))).toBe(false);
    expect(existsSync(join(archive, NAMES.workerPid))).toBe(false);
  }
});

/** A managed project with curation and one note in its index. */
function setupWithNote() {
  const project = setup(true);
  const { env, store } = project;
  const init = spawnWithStdin(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'init'], {
    input: '', cwd: env[NAMES.claudeProjectDirEnv] ?? '', env,
  });
  expect(init).toMatchObject({ ...clean, stdout: 'initialized\n' });
  const curation = join(store, NAMES.curationDir);
  writeFileSync(join(curation, INDEX_FILE), JSON.stringify({
    v: 1, project: PROJECT_ID, generation: 1, revision: 0, text: `${CONTEXT_FRAME}lesson: Keep the notes in view.`,
  }), { mode: 0o600 });
  return { ...project, curation };
}

it.each([
  ['the log is fast', [stallFsync]],
  ['each log line is slow too', [stallFsync, slowFsyncSync]],
])('gives a new session its text, its mark and its queue item when no fsync of the hook ends and %s', (_log, preloads) => {
  const { archive, env, curation } = setupWithNote();
  // The live pid and the fresh hint keep both workers out of this test.
  const pid = JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() });
  writeFileSync(join(archive, NAMES.workerPid), pid, { mode: 0o600 });
  writeFileSync(join(curation, HINT_FILE), unwrap(encodeHint({ startedMs: Date.now(), cursor: 0 })), { mode: 0o600 });

  const start = hook('SessionStart', env, 'startup', preloads.flatMap(url => ['--import', url]));
  expect(start).toMatchObject({ ...clean, stdout: expect.stringContaining('recall search') });
  expect(start).toMatchObject({ stdout: expect.stringContaining('Keep the notes in view.') });
  expect(readFileSync(join(archive, NAMES.marksDir, PROJECT_ID), 'utf8')).toBe(`${'a'.repeat(32)}\n`);
  expect(readdirSync(join(archive, NAMES.queueDir))).toEqual([expect.stringMatching(/^\d+-.*\.json$/u)]);
  // The mark and the item each spent one budget, so this run really had the stall.
  const line = `${JSON.stringify({ code: 'INTERNAL', sessionId: PROJECT_ID })}\n`;
  expect(readFileSync(join(archive, NAMES.errorLog), 'utf8')).toBe(line.repeat(2));
});

it('loads curation notes without a mark and does not queue or start either worker', () => {
  const { archive, env, curation } = setupWithNote();
  expect(hook('SessionStart', env, 'compact')).toMatchObject({ ...clean, stdout: expect.stringContaining('Keep the notes in view.') });
  expect(existsSync(join(curation, HINT_FILE))).toBe(false);
  expect(existsSync(join(archive, NAMES.queueDir))).toBe(false);
});
