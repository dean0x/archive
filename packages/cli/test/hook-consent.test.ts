import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_EVENTS, NAMES } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { afterAll, expect, it } from 'vitest';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { initializedRoot, installedRoot, OTHER_ID, PROJECT_ID, unwrap } from '../../../tests/helpers/archive-project.js';
import { recordWorkersUrl, reportSync, waitFor, workersEnded } from '../../../tests/helpers/built-bin.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { runGit } from '../../../tests/helpers/git.js';
import { SPAWN_KILL_MS, spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { queue, turn, workerEnv, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { writeCache } from '../../archive/src/agents/cache.js';
import { coverAllAgents } from '../../archive/src/agents/decision.js';
import { raiseWake } from '../../archive/src/agents/wake.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { findHeader } from '../../archive/src/store/headers.js';
import { repairAtStart } from '../../archive/src/store/repair.js';
import { HINT_FILE, INDEX_FILE, parseHint } from '../../curation/src/core/hook-files.js';
import { CONTEXT_FRAME } from '../../curation/src/core/render.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const clean = { kind: 'clean', status: 0, stdout: '', stderr: '' };
const syncReport = ['--import', reportSync];

useFakeClaude();

function setup(managed: boolean, commonStore = false) {
  const root = initializedRoot(true);
  const legacy = join(root, NAMES.dataDir);
  const store = commonStore ? join(root, NAMES.gitDir, NAMES.gitStoreDir) : legacy;
  if (commonStore) renameSync(legacy, store);
  const archive = join(store, NAMES.archiveDir);
  const marker = join(store, NAMES.project);
  const path = join(root, 'fixture-consent.json');
  const consent = (state: 'on' | 'off') => writeFileSync(path, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
    [join(root, NAMES.gitDir)]: { state, id: 'a'.repeat(32), at: '2000-01-01T00:00:00.000Z' },
  } }), { mode: 0o600 });
  consent('on');
  const env = { ...process.env, [NAMES.claudeProjectDirEnv]: root, [NAMES.consentFileEnv]: managed ? path : undefined };
  return { root, store, archive, marker, env, consent };
}

function hook(event: HookEvent, env: NodeJS.ProcessEnv, source?: string, nodeArgs: readonly string[] = [], sessionId = PROJECT_ID) {
  const input = JSON.stringify({
    hook_event_name: event, session_id: sessionId, source, agent_id: event === 'SubagentStop' ? 'a1' : null,
    transcript_path: transcriptPath(sessionId),
  });
  const flags = ['--no-experimental-sqlite', '--import', recordWorkersUrl(), ...nodeArgs];
  return spawnWithStdin(process.execPath, [...flags, bin, 'hook', event], { input, env });
}

// The test home, with every project of this file, goes after the last test.
afterAll(workersEnded);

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

it('captures after the first SIGTERM and stops on the second', async () => {
  const p = unwrap(checkActiveProject(installedRoot(true)));
  unwrap(repairAtStart(p));
  unwrap(coverAllAgents(p, { table: fixedTable('codex') }));
  unwrap(writeCache(p, { sessions: new Map(), folders: [], stamp: new Date().toISOString(), listed: new Set() }));
  unwrap(raiseWake(p));
  writeSession(p.root, PROJECT_ID, turn(p.root, 1));

  const pid = join(p.storeDir, NAMES.archiveDir, NAMES.workerPid);
  const touched = () => statSync(pid, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', bin, NAMES.captureWorkerCommand], {
    stdio: 'ignore', timeout: SPAWN_KILL_MS, killSignal: 'SIGKILL',
    env: { ...process.env, ...workerEnv(p), [NAMES.startReasonEnv]: 'tool' },
  });
  const ended = once(child, 'exit');
  try {
    expect(await Promise.race([ended, waitFor(() => touched() !== 0, SPAWN_KILL_MS)])).toBe(true);
    const first = touched();
    expect(await Promise.race([ended, waitFor(() => touched() > first, SPAWN_KILL_MS)])).toBe(true);
    expect(child.kill('SIGTERM')).toBe(true);
    queue(p, 'Stop', PROJECT_ID);
    expect(await Promise.race([ended, waitFor(() => findHeader(p, PROJECT_ID).ok, SPAWN_KILL_MS)])).toBe(true);
    expect(child.kill('SIGTERM')).toBe(true);
    expect(await ended).toEqual([null, 'SIGTERM']);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await ended;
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

function keepQueue(archive: string): void {
  writeFileSync(join(archive, NAMES.workerPid), JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 });
}

it('writes a mark and queues all six managed hook events without a disk sync', () => {
  const { archive, env, curation } = setupWithNote();
  keepQueue(archive);
  const hint = join(curation, HINT_FILE);
  expect(existsSync(hint)).toBe(false);
  const start = hook('SessionStart', { ...env, FIXTURE_REPORT_CURATION_START: '1' }, 'startup', syncReport);
  expect(start).toMatchObject({ ...clean, stdout: expect.stringContaining('recall search'), stderr: 'curation worker started\n' });
  expect(start).toMatchObject({ stdout: expect.stringContaining('Keep the notes in view.') });
  expect(parseHint(readFileSync(hint))).toMatchObject({ ok: true, value: { cursor: 0 } });
  expect(readFileSync(join(archive, NAMES.marksDir, PROJECT_ID), 'utf8')).toBe(`${'a'.repeat(32)}\n`);
  for (const event of HOOK_EVENTS) if (event !== 'SessionStart') expect(hook(event, env, undefined, syncReport)).toMatchObject(clean);
  expect(readdirSync(join(archive, NAMES.queueDir))).toHaveLength(HOOK_EVENTS.length);
  expect(existsSync(join(archive, NAMES.errorLog))).toBe(false);
});

it('raises a full queue flag without a disk sync', () => {
  const { archive, env } = setup(true);
  keepQueue(archive);
  const queue = join(archive, NAMES.queueDir);
  mkdirSync(queue, { mode: 0o700 });
  for (let i = 0; i < 5_000; i += 1) writeFileSync(join(queue, `${String(i).padStart(16, '0')}-fixture12345.json`), '', { mode: 0o600 });
  expect(hook('SessionStart', env, 'startup', syncReport)).toMatchObject({ ...clean, stdout: expect.stringContaining('recall search') });
  expect(existsSync(join(queue, NAMES.queueOverflow))).toBe(true);
  expect(readdirSync(queue)).toHaveLength(5_001);
});

it.each(['untrusted folder', 'failed write'])('prints and logs one code when a mark has a failure: %s', kind => {
  const { archive, env } = setup(true);
  if (kind === 'untrusted folder') {
    const marks = join(archive, NAMES.marksDir);
    mkdirSync(marks);
    chmodSync(marks, 0o755);
  }
  const faulty = { ...env, FIXTURE_FAIL_MARK_WRITE: kind === 'failed write' ? '1' : undefined };
  expect(hook('SessionStart', faulty, 'startup', syncReport)).toMatchObject({ ...clean, stdout: expect.stringContaining('recall search') });
  expect(existsSync(join(archive, NAMES.queueDir))).toBe(false);
  const code = kind === 'failed write' ? 'IO_ERROR' : 'UNTRUSTED_FILE';
  const log = join(archive, NAMES.errorLog);
  expect(existsSync(log)).toBe(true);
  expect(readFileSync(log, 'utf8')).toBe(`${JSON.stringify({ code, sessionId: PROJECT_ID })}\n`);
});

it('queues in the common store from a linked worktree and does nothing after off', () => {
  const { root, archive, env, consent } = setup(true, true);
  runGit(root, ['commit', '--allow-empty', '-m', 'fixture']);
  const linked = join(root, 'linked');
  runGit(root, ['worktree', 'add', '--detach', linked]);
  const worktree = { ...env, [NAMES.claudeProjectDirEnv]: linked };
  keepQueue(archive);
  expect(hook('SessionStart', worktree, 'startup')).toMatchObject({ ...clean, stdout: expect.stringContaining('recall search') });
  expect(hook('Stop', worktree)).toMatchObject(clean);
  const queue = join(archive, NAMES.queueDir);
  const items = readdirSync(queue).sort();
  expect(items).toHaveLength(2);
  consent('off');
  expect(hook('Stop', worktree)).toMatchObject(clean);
  expect(hook('SessionStart', worktree, 'startup', [], OTHER_ID)).toMatchObject(clean);
  expect(readdirSync(queue).sort()).toEqual(items);
  expect(readdirSync(join(archive, NAMES.marksDir))).toEqual([PROJECT_ID]);
});

it('loads curation notes without a mark and does not queue or start either worker', () => {
  const { archive, env, curation } = setupWithNote();
  expect(hook('SessionStart', env, 'compact')).toMatchObject({ ...clean, stdout: expect.stringContaining('Keep the notes in view.') });
  expect(existsSync(join(curation, HINT_FILE))).toBe(false);
  expect(existsSync(join(archive, NAMES.queueDir))).toBe(false);
});
