import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ERROR_MESSAGES, NAMES, err, ok, parseAgentKey, parseSessionId } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { beforeEach, expect, it, vi } from 'vitest';
import { sessionIdFor } from '../../archive/src/agents/identity.js';
import { raiseWake } from '../../archive/src/agents/wake.js';
import { claimOverflow, listQueue, raiseOverflow } from '../../archive/src/capture/queue.js';
import { withLock } from '../../archive/src/lock.js';
import { checkActiveProject as packageProject, loadLifecycle } from '@internal/archive';
import { runInit } from '../src/commands/init.js';
import { dispatchHook } from '../src/hook.js';
import { runLifecycleCommand } from '../src/commands/run.js';
import { registry } from '../src/registry.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { findHeader } from '../../archive/src/store/headers.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { thread, writeRollout } from '../../../tests/helpers/codex-rollout.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { SPAWN_KILL_MS, spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { makeFormat1 } from '../../curation/test/fixtures/schema-v1.js';

import { appendSourceFile, inProcessRunner, jsonl, uuid } from '../../../tests/helpers/transcript.js';
import { encodeFolderName } from '../../archive/src/capture/source-root.js';
import { errorCodes, queue, runWorker, runWorkerOk, sourceFolderFor, turn, workerEnv, writeSession } from '../../../tests/helpers/worker-fixture.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const nodeArgs = ['--disable-warning=ExperimentalWarning', bin];
const triggerId = unwrap(parseSessionId(uuid(1000)));
const known = unwrap(parseSessionId(uuid(1001)));
const fresh = unwrap(parseSessionId(uuid(1002)));
const clean = { kind: 'clean', status: 0, stderr: '' };
let p: ProjectRef;

useFakeClaude();

beforeEach(() => {
  const root = initializedRoot(true);
  expect(spawnWithStdin(process.execPath, [...nodeArgs, 'init'], { cwd: root, input: '' })).toMatchObject(clean);
  p = unwrap(checkActiveProject(root));
});

function managedEnv(p: ProjectRef): NodeJS.ProcessEnv {
  const path = join(p.root, 'fixture-consent.json');
  writeFileSync(path, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
    [join(p.root, NAMES.gitDir)]: { state: 'on', id: 'a'.repeat(32), at: '2026-12-14T00:01:00.000Z' },
  } }), { mode: 0o600 });
  return { ...process.env, [NAMES.consentFileEnv]: path, [NAMES.claudeProjectDirEnv]: p.root };
}

function signal() {
  let send: () => void = () => undefined;
  const received = new Promise<void>(resolve => { send = resolve; });
  return { received, send };
}

async function pauseWorker(p: ProjectRef) {
  const entered = signal();
  const release = signal();
  const finished = runWorker(p, { runner: {
    ...inProcessRunner,
    redact: async (text, cap) => {
      entered.send();
      await release.received;
      return inProcessRunner.redact(text, cap);
    },
  } });
  const ready = await Promise.race([entered.received.then(() => true), finished.then(() => false)]);
  expect(ready, 'the worker reaches its first transcript').toBe(true);
  return { finished, release: release.send };
}

const pidPath = (p: ProjectRef) => join(p.storeDir, NAMES.archiveDir, NAMES.workerPid);
const recordPath = (p: ProjectRef) => join(p.storeDir, NAMES.project);
const settingsPath = (p: ProjectRef) => join(p.root, NAMES.claudeDir, NAMES.settingsLocal);

function switchToManaged(p: ProjectRef, env: NodeJS.ProcessEnv) {
  const stale = new Date(Date.now() - 61_000);
  utimesSync(pidPath(p), stale, stale);
  return spawnWithStdin(process.execPath, [...nodeArgs, 'init'], { cwd: p.root, env, input: '' });
}

it('keeps a session without a mark out of the store after setup changes mode during capture', async () => {
  writeSession(p.root, triggerId, turn(p.root, 1));
  queue(p, 'Stop', triggerId);
  const env = managedEnv(p);
  const worker = await pauseWorker(p);
  try {
    expect(switchToManaged(p, env)).toMatchObject({ ...clean, stdout: 'initialized\n' });
    writeSession(p.root, fresh, turn(p.root, 2));
    const input = JSON.stringify({ hook_event_name: 'Stop', session_id: fresh, transcript_path: transcriptPath(fresh) });
    expect(spawnWithStdin(process.execPath, [...nodeArgs, 'hook', 'Stop'], { input, env })).toMatchObject({ ...clean, stdout: '' });
  } finally {
    worker.release();
    await worker.finished;
  }
  const found = findHeader(p, fresh);
  expect(found.ok ? 'stored' : found.error.code, 'a session without a mark has no header').toBe('NOT_FOUND');
});

it.each(['startup', 'overflow', 'claimed'] as const)('leaves sessions without a mark unchanged during a %s scan', async pass => {
  const trigger = writeSession(p.root, triggerId, turn(p.root, 1));
  const source = writeSession(p.root, known, turn(p.root, 2));
  queue(p, 'Stop', triggerId);
  queue(p, 'Stop', known);
  await runWorkerOk(p);
  appendSourceFile(trigger, jsonl(turn(p.root, 3)));
  if (pass === 'startup') queue(p, 'SessionStart', triggerId);
  else unwrap(withLock(p, 0, 1_000, () => {
    const raised = raiseOverflow(p);
    if (!raised.ok || pass === 'overflow') return raised;
    const claimed = claimOverflow(p);
    return claimed.ok ? ok(undefined) : claimed;
  }));
  expect(unwrap(listQueue(p)).items).toHaveLength(pass === 'startup' ? 1 : 0);
  const env = managedEnv(p);
  const worker = await pauseWorker(p);
  try {
    expect(switchToManaged(p, env)).toMatchObject({ ...clean, stdout: 'initialized\n' });
    appendSourceFile(source, jsonl(turn(p.root, 4)));
    writeSession(p.root, fresh, turn(p.root, 5));
  } finally {
    worker.release();
    await worker.finished;
  }
  const found = findHeader(p, fresh);
  expect({ knownEvents: storedEvents(p, known).length, newSession: found.ok ? 'stored' : found.error.code })
    .toEqual({ knownEvents: 2, newSession: 'NOT_FOUND' });
});

it('keeps capture off if setup fails after the sign and completes on retry', async () => {
  const env = managedEnv(p);
  const settings = readFileSync(settingsPath(p), 'utf8');
  const context = { cwd: p.root, node: process.execPath, entry: bin, env, registry };
  const refused = await runInit({ ...context, registry: registry.map(entry => ({ ...entry, install: () => err('IO_ERROR') })) });
  expect(refused).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^IO_ERROR:/u)] });
  expect.soft(JSON.parse(readFileSync(recordPath(p), 'utf8'))).toMatchObject({ managed: true, consent_file: env[NAMES.consentFileEnv] });
  const inode = statSync(recordPath(p)).ino;
  expect(readFileSync(settingsPath(p), 'utf8')).toBe(settings);
  writeSession(p.root, fresh, turn(p.root, 1));
  const input = JSON.stringify({ hook_event_name: 'Stop', session_id: fresh, transcript_path: transcriptPath(fresh) });
  const standAloneEnv = { ...env, [NAMES.consentFileEnv]: undefined };
  expect(spawnWithStdin(process.execPath, [...nodeArgs, 'hook', 'Stop'], { input, env: standAloneEnv })).toMatchObject({ ...clean, stdout: '' });
  expect(existsSync(join(p.storeDir, NAMES.archiveDir, NAMES.queueDir))).toBe(false);
  expect(await runWorker(p)).toEqual(err('NOT_ACTIVE'));
  expect(findHeader(p, fresh)).toEqual(err('NOT_FOUND'));
  expect(await runInit(context)).toMatchObject({ exitCode: 0 });
  expect(statSync(recordPath(p)).ino).toBe(inode);
  expect(await runInit(context)).toMatchObject({ exitCode: 0, stdout: ['already initialized'] });
});

it('A managed project with Codex sessions stores none, before and after consent, and refuses add', async () => {
  const codexHome = realpathSync(mkdtempSync(join(homedir(), 'codex-home-')));
  writeRollout(codexHome, thread(1), { cwd: p.root, at: '2026-12-29T13:00:00.000Z' });
  const consented = managedEnv(p);
  expect(spawnWithStdin(process.execPath, [...nodeArgs, 'init'], { cwd: p.root, env: consented, input: '' }))
    .toMatchObject(clean);
  const noConsent = join(p.root, 'fixture-no-consent.json');
  writeFileSync(noConsent, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {} }), { mode: 0o600 });
  const codex = parseAgentKey('codex');
  const stored = unwrap(sessionIdFor('reader', unwrap(codex), thread(1)));
  const table = fixedTable('codex');
  const send = `${JSON.stringify({ archive: 1, agent: 'my-agent', session: 'run-42', folder: p.root })}\n` +
    `${JSON.stringify({ kind: 'prompt', text: 'one line' })}\n`;

  for (const env of [{ ...consented, [NAMES.consentFileEnv]: noConsent }, consented]) {
    unwrap(raiseWake(p));
    await runWorker(p, { table }, {
      ...env, CODEX_HOME: codexHome, [NAMES.startReasonEnv]: 'command', [NAMES.projectRootEnv]: p.root,
    });
    const refused = spawnWithStdin(process.execPath, [...nodeArgs, 'add'], { cwd: p.root, env, input: send });

    expect(findHeader(p, stored)).toEqual(err('NOT_FOUND'));
    expect(refused).toMatchObject({
      kind: 'failed', status: 1, stdout: '',
      stderr: `NOT_ACTIVE: ${ERROR_MESSAGES.NOT_ACTIVE}\na managed project takes no add\n`,
    });
  }
});

it('drops an old queue item quietly when the managed worker runs', async () => {
  writeSession(p.root, fresh, turn(p.root, 1));
  queue(p, 'Stop', fresh);
  const env = managedEnv(p);
  expect(spawnWithStdin(process.execPath, [...nodeArgs, 'init'], { cwd: p.root, env, input: '' })).toMatchObject(clean);
  expect(unwrap(listQueue(p)).items).toHaveLength(1);
  expect(await runWorker(p, {}, { ...env, [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: p.root })).toMatchObject({ ok: true, value: { refused: 1 } });
  expect(unwrap(listQueue(p)).items).toHaveLength(0);
  expect(findHeader(p, fresh)).toEqual(err('NOT_FOUND'));
  expect(errorCodes(p)).toEqual([]);
});

it('completes a legacy store without its ignore file and sets managed mode before install', async () => {
  const ignore = join(p.storeDir, NAMES.ignoreFile);
  unlinkSync(ignore);
  unlinkSync(settingsPath(p));
  const env = managedEnv(p);
  const install = vi.fn(() => {
    expect(JSON.parse(readFileSync(recordPath(p), 'utf8'))).toMatchObject({ managed: true });
    expect(existsSync(settingsPath(p))).toBe(false);
    return ok(undefined);
  });
  const result = await runInit({ cwd: p.root, node: process.execPath, entry: bin, env,
    registry: [{ ...registry[0]!, install }, ...registry] });
  expect(result).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
  expect(install).toHaveBeenCalledOnce();
  expect(readFileSync(ignore, 'utf8')).toBe('*\n');
  expect(existsSync(settingsPath(p))).toBe(true);
});

it('leaves a legacy store without its ignore file unchanged if the main lock is busy', () => {
  const env = managedEnv(p);
  // Do not open a second file descriptor for the lock database in the lock holder.
  const skip = [join(NAMES.dataDir, NAMES.archiveDir, NAMES.lock)];
  const { result, before, after } = unwrap(withLock(p, 0, 1_000, () => {
    unlinkSync(join(p.storeDir, NAMES.ignoreFile));
    const before = snapshot(p.root, skip);
    const result = spawnWithStdin(process.execPath, [...nodeArgs, 'init'], {
      cwd: p.root, env, input: '', killAfterMs: 2 * SPAWN_KILL_MS,
    });
    return ok({ result, before, after: snapshot(p.root, skip) });
  }));
  expect(result).toMatchObject({ kind: 'failed', status: 1, stdout: '',
    stderr: 'LOCK_BUSY: The archive is busy. Run init again in a moment.\n' });
  expect(after).toEqual(before);
}, 3 * SPAWN_KILL_MS);

it('refuses plain init on a managed legacy store without its ignore file and changes nothing', async () => {
  const env = managedEnv(p);
  const context = { cwd: p.root, node: process.execPath, entry: bin, env, registry };
  expect(await runInit(context)).toMatchObject({ exitCode: 0 });
  unlinkSync(join(p.storeDir, NAMES.ignoreFile));
  unlinkSync(settingsPath(p));
  unlinkSync(join(p.root, NAMES.gitDir, NAMES.gitInstallLock));
  const before = snapshot(p.root);
  expect(await runInit({ ...context, env: { ...env, [NAMES.consentFileEnv]: undefined } }))
    .toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringContaining('archive init --stand-alone')] });
  expect(snapshot(p.root)).toEqual(before);
});

it('requires a terminal and the flag to return a managed store to stand-alone mode', async () => {
  const env = managedEnv(p);
  const context = { cwd: p.root, node: process.execPath, entry: bin, env, registry };
  expect(await runInit(context)).toMatchObject({ exitCode: 0 });
  const record = readFileSync(recordPath(p), 'utf8');
  expect.soft(JSON.parse(record)).toHaveProperty('consent_file', env[NAMES.consentFileEnv]);
  const settings = readFileSync(settingsPath(p), 'utf8');
  const flag = ['--stand-alone'];
  expect(await runLifecycleCommand('init', flag, { ...context, terminal: true })).toMatchObject({ exitCode: 1 });
  const standAlone = { ...context, env: { ...env, [NAMES.consentFileEnv]: undefined } };
  expect(await runLifecycleCommand('init', [], { ...standAlone, terminal: true }))
    .toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/archive init --stand-alone\. .* also earlier ones .* when storage was off\.$/u)] });
  expect(await runLifecycleCommand('init', flag, { ...standAlone, terminal: false }))
    .toMatchObject({ exitCode: 1, stderr: [expect.stringContaining('terminal')] });
  expect(readFileSync(recordPath(p), 'utf8')).toBe(record);
  expect(readFileSync(settingsPath(p), 'utf8')).toBe(settings);
  expect(await runLifecycleCommand('init', flag, { ...standAlone, terminal: true }))
    .toMatchObject({ exitCode: 0, stdout: expect.arrayContaining([expect.stringMatching(/^From now on .* also earlier ones .* when storage was off\.$/u)]) });
  const standaloneRecord: unknown = JSON.parse(readFileSync(recordPath(p), 'utf8'));
  expect(standaloneRecord).not.toHaveProperty('managed');
  expect(standaloneRecord).not.toHaveProperty('consent_file');
  const inode = statSync(recordPath(p)).ino;
  expect(await runLifecycleCommand('init', flag, { ...standAlone, terminal: true })).toMatchObject({ exitCode: 0, stdout: ['already initialized'] });
  expect(statSync(recordPath(p)).ino).toBe(inode);
});

it('stores an earlier session after the return to stand-alone mode and none before', async () => {
  const env = managedEnv(p);
  const context = { cwd: p.root, node: process.execPath, entry: bin, env, registry, terminal: true };
  const standAlone = { ...context, env: { ...env, [NAMES.consentFileEnv]: undefined } };
  const earlier = () => { const found = findHeader(p, known); return found.ok ? 'stored' : found.error.code; };
  expect(await runInit(context)).toMatchObject({ exitCode: 0 });
  p = unwrap(checkActiveProject(p.root));
  writeSession(p.root, known, turn(p.root, 1));
  writeSession(p.root, fresh, turn(p.root, 2));

  queue(p, 'SessionStart', fresh);
  expect(await runWorker(p, {}, { ...workerEnv(p), [NAMES.consentFileEnv]: env[NAMES.consentFileEnv] })).toMatchObject({ ok: true });
  expect(unwrap(listQueue(p)).items).toEqual([]);
  expect(earlier()).toBe('NOT_FOUND');

  expect(await runLifecycleCommand('init', [], standAlone)).toMatchObject({ exitCode: 1 });
  queue(p, 'SessionStart', fresh);
  expect(await runWorker(p)).toEqual(err('NOT_ACTIVE'));
  expect(earlier()).toBe('NOT_FOUND');

  expect(await runLifecycleCommand('init', ['--stand-alone'], standAlone)).toMatchObject({ exitCode: 0 });
  p = unwrap(checkActiveProject(p.root));
  await runWorkerOk(p);
  expect(earlier()).toBe('stored');
  expect(storedEvents(p, known)).toHaveLength(2);
});

it('completes the setup of a stand-alone store with the flag', async () => {
  const settings = readFileSync(settingsPath(p), 'utf8');
  unlinkSync(settingsPath(p));
  const env = { ...process.env, [NAMES.consentFileEnv]: undefined };
  const context = { cwd: p.root, node: process.execPath, entry: bin, env, registry, terminal: true };
  expect(await runLifecycleCommand('init', ['--stand-alone'], context)).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
  expect(readFileSync(settingsPath(p), 'utf8')).toBe(settings);
});

it.each(['another profile', 'another folder'])('does not store an older session when a new session in %s has its id', async place => {
  const env = managedEnv(p);
  expect(await runInit({ cwd: p.root, node: process.execPath, entry: bin, env, registry })).toMatchObject({ exitCode: 0 });
  p = unwrap(checkActiveProject(p.root));
  const oldFolder = place === 'another folder' ? sourceFolderFor(p.root)
    : join(p.root, 'profile-a', NAMES.claudeProjectsDir, encodeFolderName(p.root));
  writeSession(p.root, known, turn(p.root, 1), oldFolder);
  const start = { registry: [], consentPath: env[NAMES.consentFileEnv], resolveProject: () => packageProject(p.root), logError: () => undefined };
  const input = JSON.stringify({
    hook_event_name: 'SessionStart', session_id: known, source: 'startup', transcript_path: transcriptPath(known),
  });
  await dispatchHook('SessionStart', ok(input), p.root, start as never);
  expect(readFileSync(join(p.storeDir, NAMES.archiveDir, NAMES.marksDir, known), 'utf8')).toBe(`${'a'.repeat(32)}\n`);
  queue(p, 'SessionStart', known);
  const report = await runWorker(p, {}, { ...workerEnv(p), [NAMES.consentFileEnv]: env[NAMES.consentFileEnv],
    ...(place === 'another profile' ? { [NAMES.claudeConfigDirEnv]: join(p.root, 'profile-a') } : {}) });
  const found = findHeader(p, known);
  expect({ report, codes: errorCodes(p), session: found.ok ? 'stored' : found.error.code }).toMatchObject({ report: { ok: true }, codes: [], session: 'NOT_FOUND' });
});

it('waits for a live capture worker and leaves setup unchanged at the limit', async () => {
  const env = managedEnv(p);
  const lifecycle = unwrap(await loadLifecycle());
  const fingerprint = unwrap(lifecycle.installFingerprint(p.root));
  const files = [recordPath(p), settingsPath(p), join(p.root, NAMES.gitDir, NAMES.gitInfoDir, NAMES.gitExclude)];
  const contents = files.map(path => readFileSync(path, 'utf8'));
  writeFileSync(pidPath(p), JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 });
  const began = signal();
  const progress = vi.fn(began.send);
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  try {
    const result = runInit({ cwd: p.root, node: process.execPath, entry: bin, registry, env, progress });
    await began.received;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({ exitCode: 1, stderr: ['LOCK_BUSY: The archive is busy. Run init again in a moment.'] });
    expect(progress).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
  expect(unwrap(lifecycle.installFingerprint(p.root))).toBe(fingerprint);
  expect(files.map(path => readFileSync(path, 'utf8'))).toEqual(contents);
});

async function format1Context(managed: boolean) {
  const env = managed ? managedEnv(p) : { PATH: '/usr/bin:/bin' };
  const context = { cwd: p.root, node: process.execPath, entry: bin, env, registry, terminal: true };
  expect(await runInit(context)).toMatchObject({ exitCode: 0 });
  const dir = join(p.storeDir, NAMES.curationDir);
  renameSync(dir, join(p.root, 'fixture-old-curation'));
  makeFormat1(dir, p.projectId);
  return { ...context, env: { ...env, [NAMES.consentFileEnv]: undefined } };
}

const managedFormat1 = () => format1Context(true);

it.each([{ args: [] }, { args: ['--purge'] }])('refuses uninstall $args before a change on a managed format 1 store', async ({ args }) => {
  const context = await managedFormat1();
  const before = snapshot(p.root);

  const result = await runLifecycleCommand('uninstall', args, context);

  expect.soft(result).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^UPGRADE_MANAGED: /u)] });
  expect(JSON.stringify(snapshot(p.root)) === JSON.stringify(before)).toBe(true);
});

function curationFormat(p: ProjectRef): unknown {
  const db = new DatabaseSync(join(p.storeDir, NAMES.curationDir, 'curation.db'), { readOnly: true });
  try { return db.prepare('PRAGMA user_version').get()?.user_version; } finally { db.close(); }
}

it('reports a notes format upgrade only on the run that upgrades it', async () => {
  const context = await format1Context(false);
  const note = 'The notes store now uses format 2. Version 0.3 cannot read it.';

  const upgraded = await runInit(context);
  expect(upgraded.stdout[0]).toBe('already initialized');
  expect(upgraded.stdout).toContain(note);
  expect(curationFormat(p)).toBe(2);
  expect((await runInit(context)).stdout).not.toContain(note);
});

it('keeps format 1 if hook setup fails before init --stand-alone changes the mode', async () => {
  const context = await managedFormat1();
  const afterPreflight = () => writeFileSync(settingsPath(p), '{');

  const result = await runLifecycleCommand('init', ['--stand-alone'], { ...context, afterPreflight });

  expect(result).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^SETTINGS_UNPARSABLE: /u)] });
  expect(JSON.parse(readFileSync(recordPath(p), 'utf8'))).toMatchObject({ managed: true });
  expect(curationFormat(p)).toBe(1);
});

it('ends managed mode with init --stand-alone on a format 1 store', async () => {
  const context = await managedFormat1();

  expect(await runLifecycleCommand('init', ['--stand-alone'], context)).toMatchObject({ exitCode: 0, stderr: [] });
  expect(JSON.parse(readFileSync(recordPath(p), 'utf8'))).not.toHaveProperty('managed');
  expect(curationFormat(p)).toBe(2);
});
