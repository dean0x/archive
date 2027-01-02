import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject, hookEntries, install, preflightInit, loadLifecycle, readEvents, settingsFile } from '@internal/archive';
import { ERROR_MESSAGES, HOOK_EVENTS, NAMES, ok } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, initializedRoot, PROJECT_ID, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { runBuiltHook, waitFor } from '../../../tests/helpers/built-bin.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { turn, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { runGit } from '../../../tests/helpers/git.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runInit } from '../src/commands/init.js';
import { registry } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
useFakeClaude();

/** The report of the archive in the output of `doctor`: the text between its name and the report of the next module. */
function archiveReport(text: string): Record<string, unknown> {
  const end = text.indexOf(`\n${NAMES.curationDir}: `);
  return JSON.parse(text.slice(NAMES.archiveDir.length + 2, end === -1 ? undefined : end)) as Record<string, unknown>;
}

function fresh(git: boolean): string {
  const root = emptyRoot(git);
  roots.push(root);
  return root;
}

/** Run the built bin the way a person does: the command in a terminal, no stdin. */
const cli = (cwd: string, ...args: string[]) => {
  const run = spawnWithStdin(process.execPath, ['--disable-warning=ExperimentalWarning', bin, ...args], { input: '', cwd });
  if (run.kind === 'harness-error') throw run.error;
  return run;
};

it.each([true, false])('names Git when no Git program starts, and changes no file (Git project: %j)', git => {
  const root = fresh(git);
  const noPrograms = join(root, 'no-programs');
  mkdirSync(noPrograms);
  const before = snapshot(root);
  const run = spawnWithStdin(process.execPath, [bin, 'init'], { input: '', cwd: root, env: { ...process.env, PATH: noPrograms } });
  expect(run).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: `GIT_FAILED: ${ERROR_MESSAGES.GIT_FAILED}\n` });
  expect(snapshot(root)).toEqual(before);
});

const commonStore = (root: string, ...parts: string[]) => join(root, NAMES.gitDir, NAMES.gitStoreDir, ...parts);
const dataPath = (root: string, ...parts: string[]) => existsSync(join(root, NAMES.gitDir))
  ? commonStore(root, ...parts) : join(root, NAMES.dataDir, ...parts);
const settingsPath = (root: string) => join(root, NAMES.claudeDir, NAMES.settingsLocal);
const readSettings = (root: string) => JSON.parse(readFileSync(settingsPath(root), 'utf8')) as Record<string, unknown>;
const context = (cwd: string) => ({ cwd, node: process.execPath, entry: bin, registry });
const hookCommands = (settings: Record<string, unknown>, event: string): string[] => {
  const groups = (settings['hooks'] as Record<string, { hooks: { command: string }[] }[]>)[event] ?? [];
  return groups.flatMap(group => group.hooks.map(hook => hook.command));
};
const readRecord = (root: string): unknown => JSON.parse(readFileSync(dataPath(root, NAMES.archiveDir, NAMES.install), 'utf8'));
/** The hook entries that init of this bin records: the event and the exact command of each. */
const ownHooks = (root: string) => unwrap(hookEntries(root, { node: process.execPath, entry: bin })).map(({ event, command }) => ({ event, command }));

it.each([true, false])('writes the data folder, the install record and one hook entry per event (Git: %s)', git => {
  const root = fresh(git);
  const run = cli(root, 'init');
  expect(run).toMatchObject({ kind: 'clean', stdout: 'initialized\n', stderr: '' });
  expect(JSON.parse(readFileSync(dataPath(root, NAMES.project), 'utf8'))).toMatchObject({ schema: 1, remote: null });
  expect(existsSync(dataPath(root, NAMES.archiveDir, NAMES.install))).toBe(true);
  expect(existsSync(join(root, NAMES.gitDir, NAMES.anchor))).toBe(git);
  // Curation installs its store only in a project with a git anchor; with none it stays inactive and init still succeeds.
  expect(existsSync(dataPath(root, NAMES.curationDir))).toBe(git);
  const settings = readSettings(root);
  expect(settings).not.toHaveProperty('autoMemoryEnabled');
  expect(settings).not.toHaveProperty('autoDreamEnabled');
  const expected = unwrap(hookEntries(root, { node: process.execPath, entry: bin }));
  expect(expected.map(spec => spec.event).sort()).toEqual([...HOOK_EVENTS].sort());
  for (const spec of expected) expect(hookCommands(settings, spec.event)).toEqual([spec.command]);
  expect(readRecord(root)).toEqual({ nativeMemoryUntouched: true, hooks: ownHooks(root) });
});

it('names the folder it keeps and removes only its own leftover folders', async () => {
  const root = fresh(false);
  const [other, own, empty] = ['1', '2', '3'].map(digit => join(root, `${NAMES.dataTempPrefix}${digit.repeat(12)}`)) as [string, string, string];
  for (const folder of [other, own, empty]) mkdirSync(folder, { mode: 0o700 });
  const note = join(other, 'note.txt');
  writeFileSync(note, 'keep this', { mode: 0o600 });
  writeFileSync(join(own, NAMES.project), projectBytes(PROJECT_ID), { mode: 0o600 });

  const run = await runInit(context(root));

  expect.soft(run).toMatchObject({ exitCode: 0, stdout: ['initialized', `This folder stays: ${JSON.stringify(other)}.`] });
  expect.soft(existsSync(note)).toBe(true);
  expect(existsSync(own) || existsSync(empty)).toBe(false);
});

it('refuses managed init without Git and changes nothing', () => {
  const root = fresh(false);
  const before = snapshot(root);
  const env = { ...process.env, [NAMES.consentFileEnv]: join(root, 'fixture-consent.json') };
  const run = spawnWithStdin(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'init'], { input: '', cwd: root, env });
  expect(run).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: expect.stringMatching(/^NO_ANCHOR: /u) });
  expect(snapshot(root)).toEqual(before);
});

it('saves, updates and clears the consent path on managed init', async () => {
  const root = fresh(true);
  const path = join(root, 'fixture-consent.json');
  const next = join(root, 'next-consent.json');
  const init = (value: string) => runInit({ ...context(root), env: { ...process.env, [NAMES.consentFileEnv]: value } });
  const record = () => JSON.parse(readFileSync(dataPath(root, NAMES.project), 'utf8')) as Record<string, unknown>;

  expect(await init(path)).toMatchObject({ exitCode: 0, stdout: ['initialized'], stderr: [] });
  expect.soft(record()).toMatchObject({ managed: true, consent_file: path });
  expect(await init(path)).toMatchObject({ exitCode: 0, stdout: ['already initialized'], stderr: [] });
  expect.soft(await init(next)).toMatchObject({ exitCode: 0, stdout: ['initialized'], stderr: [] });
  expect.soft(record()).toMatchObject({ managed: true, consent_file: next });
  const report = cli(root, 'doctor');
  expect(report).toMatchObject({ kind: 'clean', stderr: '' });
  expect(report.stdout).not.toContain(next);
  expect.soft(await init('')).toMatchObject({ exitCode: 0, stdout: ['initialized'], stderr: [] });
  expect(record()).toHaveProperty('managed', true);
  expect(record()).not.toHaveProperty('consent_file');
  expect.soft(await init(path)).toMatchObject({ exitCode: 0, stdout: ['initialized'], stderr: [] });
  expect(record()).toMatchObject({ managed: true, consent_file: path });
});

it.skipIf(process.platform === 'win32')('does not save a drive path on this host', async () => {
  const root = fresh(true);
  const env = { ...process.env, [NAMES.consentFileEnv]: 'C:\\consent.json' };

  expect(await runInit({ ...context(root), env })).toMatchObject({ exitCode: 0 });
  const record: unknown = JSON.parse(readFileSync(dataPath(root, NAMES.project), 'utf8'));
  expect(record).toHaveProperty('managed', true);
  expect(record).not.toHaveProperty('consent_file');
});

it('changes no byte on a second run and says so', () => {
  const root = fresh(true);
  expect(cli(root, 'init')).toMatchObject({ stdout: 'initialized\n' });
  const before = snapshot(root, ['.git']);
  expect(cli(root, 'init')).toMatchObject({ kind: 'clean', stdout: 'already initialized\n', stderr: '' });
  expect(snapshot(root, ['.git'])).toEqual(before);
});

it('keeps user settings without saving native memory values', () => {
  const root = fresh(false);
  mkdirSync(join(root, NAMES.claudeDir));
  const mine = { permissions: { allow: ['Bash(ls)'] }, autoMemoryEnabled: true, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
  writeFileSync(settingsPath(root), JSON.stringify(mine), { mode: 0o600 });
  expect(cli(root, 'init')).toMatchObject({ stdout: 'initialized\n' });
  expect(readSettings(root)).toMatchObject({ permissions: mine.permissions, autoMemoryEnabled: true });
  expect(hookCommands(readSettings(root), 'Stop')).toHaveLength(2);
  expect(hookCommands(readSettings(root), 'Stop')).toContain('echo mine');
  expect(readRecord(root)).toEqual({ nativeMemoryUntouched: true, hooks: ownHooks(root) });
});

it('prints the code of a refusal and leaves the tree and the settings byte-identical', () => {
  const home = cli(homedir(), 'init');
  expect(home).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
  expect(home.kind === 'failed' && home.stderr).toMatch(/^ROOT_REFUSED: [^\n]+\n$/u);
  const plain = fresh(false);
  mkdirSync(dataPath(plain), { mode: 0o700 });
  mkdirSync(join(plain, NAMES.claudeDir));
  writeFileSync(settingsPath(plain), '{"broken":', { mode: 0o600 });
  const before = snapshot(plain);
  const untrusted = cli(plain, 'init');
  expect(untrusted.kind === 'failed' && untrusted.stderr).toMatch(/^SETTINGS_UNPARSABLE: /u);
  expect(snapshot(plain)).toEqual(before);
  writeFileSync(settingsPath(plain), '{}', { mode: 0o600 });
  const empty = snapshot(plain);
  const refused = cli(plain, 'init');
  expect(refused.kind === 'failed' && refused.stderr).toMatch(/^UNTRUSTED_FILE: /u);
  expect(snapshot(plain)).toEqual(empty);
});

it('gives TRACKED_FILES for a data folder with a tracked file and writes nothing', () => {
  const root = initializedRoot(true);
  roots.push(root);
  runGit(root, ['add', '-f', join(NAMES.dataDir, NAMES.project)]);
  const before = snapshot(root, ['.git']);
  const run = cli(root, 'init');
  expect(run.kind === 'failed' && run.stderr).toMatch(/^TRACKED_FILES: /u);
  expect(snapshot(root, ['.git'])).toEqual(before);
});

it('prints no path and no input in a failure message', () => {
  const root = fresh(false);
  mkdirSync(dataPath(root), { mode: 0o700 });
  const run = cli(root, 'init');
  expect(run.kind === 'failed' && run.stderr).not.toContain(root);
  expect(run.kind === 'failed' && run.stderr.trimEnd().split('\n')).toHaveLength(1);
});

it('refuses an argument that it does not know before it does any work', () => {
  const root = fresh(false);
  const before = snapshot(root);
  const run = cli(root, 'init', '--force');
  expect(run.kind === 'failed' && run.stderr).toMatch(/^BAD_INPUT: /u);
  expect(snapshot(root)).toEqual(before);
});

it('finishes after a crash that left a temp data folder or an anchor with no data folder', () => {
  const root = fresh(true);
  const common = join(root, NAMES.gitDir);
  const leftover = join(common, `${NAMES.dataTempPrefix}0123456789ab`);
  mkdirSync(leftover, { mode: 0o700 });
  writeFileSync(join(leftover, NAMES.project), projectBytes(), { mode: 0o600 });
  writeFileSync(join(common, NAMES.anchor), `${PROJECT_ID}\n`, { mode: 0o600 });
  expect(cli(root, 'init')).toMatchObject({ kind: 'clean', stdout: 'initialized\n' });
  expect(readdirSync(common).filter(name => name.startsWith(NAMES.dataTempPrefix))).toEqual([]);
  expect(JSON.parse(readFileSync(dataPath(root, NAMES.project), 'utf8'))).toMatchObject({ project_id: PROJECT_ID });
});

it('refuses an empty data folder from another tool and changes nothing', () => {
  const root = fresh(false);
  mkdirSync(dataPath(root), { mode: 0o700 });
  const before = snapshot(root);
  const run = cli(root, 'init');
  expect(run.kind === 'failed' && run.stderr).toMatch(/^UNTRUSTED_FILE: /u);
  expect(snapshot(root)).toEqual(before);
});

// Every state that a run killed between two steps can leave. The next run completes the missing steps.
const STATES = [
  { name: 'only the data folder', steps: 1 },
  { name: 'the data folder and the install record', steps: 2 },
  { name: 'some of the hook entries', steps: 3 },
];

it.each(STATES)('completes from $name and leaves native memory unchanged', async ({ steps }) => {
  const root = fresh(true);
  mkdirSync(join(root, NAMES.claudeDir));
  writeFileSync(settingsPath(root), JSON.stringify({ autoMemoryEnabled: true }), { mode: 0o600 });
  const plan = unwrap(preflightInit(root, { probe: () => ok(undefined) }));
  const lifecycle = unwrap(await loadLifecycle());
  const p = unwrap(lifecycle.createProject(plan));
  if (steps >= 2) unwrap(install(p));
  if (steps >= 3) {
    const specs = unwrap(hookEntries(root, { node: process.execPath, entry: bin }));
    unwrap(settingsFile.merge(p, { hooks: specs.slice(0, 2) }));
  }
  const run = await runInit(context(root));
  expect(run).toMatchObject({ exitCode: 0, stderr: [] });
  expect(readRecord(root)).toEqual({ nativeMemoryUntouched: true, hooks: ownHooks(root) });
  const settings = readSettings(root);
  expect(settings).toMatchObject({ autoMemoryEnabled: true });
  expect(settings).not.toHaveProperty('autoDreamEnabled');
  for (const event of HOOK_EVENTS) expect(hookCommands(settings, event)).toHaveLength(1);
  expect(await runInit(context(root))).toMatchObject({ stdout: ['already initialized'] });
});

it('preserves native memory across init and uninstall, and keeps the data', () => {
  const root = fresh(false);
  mkdirSync(join(root, NAMES.claudeDir));
  const mine = { permissions: { allow: ['Bash(ls)'] }, autoMemoryEnabled: true };
  writeFileSync(settingsPath(root), JSON.stringify(mine), { mode: 0o600 });
  cli(root, 'init');
  expect(cli(root, 'uninstall')).toMatchObject({ kind: 'clean', stdout: 'uninstalled\n', stderr: '' });
  expect(readSettings(root)).toEqual(mine);
  expect(existsSync(dataPath(root, NAMES.archiveDir, NAMES.install))).toBe(false);
  expect(existsSync(dataPath(root, NAMES.project))).toBe(true);
  // A later init can use the same data.
  expect(cli(root, 'init')).toMatchObject({ stdout: 'initialized\n' });
}, 40_000);

it('removes the data folder and the anchor on uninstall --purge, and a later init makes a new project', () => {
  const root = fresh(true);
  cli(root, 'init');
  const first = JSON.parse(readFileSync(dataPath(root, NAMES.project), 'utf8')) as { project_id: string };
  expect(cli(root, 'uninstall', '--purge')).toMatchObject({
    kind: 'clean', stdout: `Remove the store ${commonStore(root)}\nuninstalled and purged\n`,
  });
  expect(existsSync(dataPath(root))).toBe(false);
  expect(existsSync(join(root, NAMES.gitDir, NAMES.anchor))).toBe(false);
  expect(readdirSync(root).filter(name => name.startsWith(NAMES.dataTempPrefix))).toEqual([]);
  expect(cli(root, 'init')).toMatchObject({ stdout: 'initialized\n' });
  const second = JSON.parse(readFileSync(dataPath(root, NAMES.project), 'utf8')) as { project_id: string };
  expect(second.project_id).not.toBe(first.project_id);
}, 40_000);

it('refuses uninstall and doctor before init, and an unknown argument', () => {
  const root = fresh(true);
  for (const command of ['uninstall', 'doctor']) {
    const run = cli(root, command);
    expect(run).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
    expect(run.kind === 'failed' && run.stderr).toMatch(/^NOT_ACTIVE: /u);
  }
  const unknown = cli(root, 'uninstall', '--all');
  expect(unknown.kind === 'failed' && unknown.stderr).toMatch(/^BAD_INPUT: /u);
}, 40_000);

it('reports setup as ok after managed init replaces the hooks of an older stand-alone entry', async () => {
  const root = fresh(true);
  const oldEntry = join(fresh(false), 'old-bin.js');
  writeFileSync(oldEntry, '');
  expect(await runInit({ ...context(root), entry: oldEntry })).toMatchObject({ exitCode: 0 });
  const env = { ...process.env, [NAMES.consentFileEnv]: '' };
  const setup = () => {
    const run = spawnWithStdin(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'doctor'],
      { input: '', cwd: root, env });
    return run.kind === 'clean' ? archiveReport(run.stdout).setup : undefined;
  };
  expect(setup()).toBe('NOT_ACTIVE');
  expect(await runInit({ ...context(root), env })).toMatchObject({ exitCode: 0 });
  expect(setup()).toBe('ok');
});

it('prints the report of the doctor with the hook entries of this bin all present', () => {
  const root = fresh(false);
  cli(root, 'init');
  const run = cli(root, 'doctor');
  expect(run).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  const text = run.kind === 'clean' ? run.stdout : '';
  expect(text.startsWith(`${NAMES.archiveDir}: {`)).toBe(true);
  expect(text).toContain(`\n${NAMES.curationDir}: {`);
  const report = archiveReport(text);
  expect(report).toMatchObject({ fts5: 'ok', lock: 'free', untrusted: [], hooks: { missing: [], foreign: [] } });
  expect(report).toMatchObject({ capture: { uncapturedBytes: { kind: 'exact', bytes: 0 } }, sizes: { archiveBytes: { kind: 'exact' } } });
  expect(text).not.toContain(root);
});

it('reports the session error when a managed start cannot write its mark', () => {
  const root = fresh(true);
  const consent = join(root, 'fixture-consent.json');
  writeFileSync(consent, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
    [join(root, NAMES.gitDir)]: { state: 'on', id: 'a'.repeat(32), at: '2000-01-01T00:00:00.000Z' },
  } }), { mode: 0o600 });
  const env = { ...process.env, [NAMES.consentFileEnv]: consent, [NAMES.claudeProjectDirEnv]: root };
  const run = (args: string[], input = '') => spawnWithStdin(process.execPath, [bin, ...args], { cwd: root, env, input });
  expect(run(['init'])).toMatchObject({ kind: 'clean' });
  const marks = commonStore(root, NAMES.archiveDir, NAMES.marksDir);
  mkdirSync(marks, { recursive: true });
  chmodSync(marks, 0o755);
  const input = JSON.stringify({
    hook_event_name: 'SessionStart', session_id: SESSION, source: 'startup', transcript_path: transcriptPath(SESSION),
  });
  expect(run(['hook', 'SessionStart'], input)).toMatchObject({ kind: 'clean' });
  const doctor = run(['doctor']);
  expect(doctor).toMatchObject({ kind: 'clean' });
  expect(doctor.kind === 'clean' && archiveReport(doctor.stdout).errorLog).toEqual({
    lines: 1, last: { code: 'UNTRUSTED_FILE', sessionId: SESSION },
  });
});

const UNUSED_NOTE = 'An older store in .archive/ is not in use. Its sessions stay on disk.';
const PARTIAL_PURGE = 'Uninstalled and removed the active store. The older store in .archive/ stays on disk.';

it.each(['older', 'same id', 'foreign'])('reports what stays after a purge (store: %s)', kind => {
  const root = fresh(false);
  const legacy = dataPath(root);
  mkdirSync(legacy, { mode: 0o700 });
  const record = join(legacy, NAMES.project);
  writeFileSync(record, kind === 'older' ? projectBytes() : '{"tool":"other"}', { mode: 0o600 });
  runGit(root, ['init']);
  const init = cli(root, 'init');
  if (kind === 'same id') writeFileSync(record, readFileSync(commonStore(root, NAMES.project)));
  const before = snapshot(legacy);
  const repeated = cli(root, 'init');
  const doctor = cli(root, 'doctor');
  const plain = cli(root, 'uninstall');
  const purge = cli(root, 'uninstall', '--purge');
  const note = kind === 'foreign' ? '' : `${UNUSED_NOTE}\n`;
  expect.soft(init).toMatchObject({ kind: 'clean', stdout: `initialized\n${kind === 'older' ? note : ''}`, stderr: '' });
  expect.soft(repeated).toMatchObject({ kind: 'clean', stdout: `already initialized\n${note}`, stderr: '' });
  expect(doctor).toMatchObject({ kind: 'clean', stderr: '' });
  expect.soft(doctor.stdout.split('\n').filter(line => line === UNUSED_NOTE)).toEqual(note === '' ? [] : [UNUSED_NOTE]);
  expect(plain).toMatchObject({ kind: 'clean', stdout: 'uninstalled\n', stderr: '' });
  expect.soft(purge).toMatchObject({ kind: 'clean', stdout: `Remove the store ${commonStore(root)}\n${note === '' ? 'uninstalled and purged' : PARTIAL_PURGE}\n`, stderr: '' });
  expect(existsSync(commonStore(root))).toBe(false);
  expect(snapshot(legacy)).toEqual(before);
}, 40_000);

const LEGACY_NOTE = 'This store is in the project folder. To get the new place: archive uninstall --purge, then archive init. This deletes the stored sessions.';

it.each([true, false])('prints the legacy store note only for Git (Git: %s)', git => {
  const root = initializedRoot(git);
  roots.push(root);
  expect(cli(root, 'init')).toMatchObject({ kind: 'clean' });
  const run = cli(root, 'doctor');
  expect(run.kind).toBe('clean');
  expect(run.stdout.split('\n').filter(line => line === LEGACY_NOTE)).toHaveLength(git ? 1 : 0);
});

it.each([false, true])('uses the common store for the full CLI lifecycle (linked worktree: %s)', async linked => {
  const root = fresh(true);
  const cwd = linked ? fresh(false) : root;
  if (linked) {
    runGit(root, ['commit', '--allow-empty', '-m', 'fixture']);
    runGit(root, ['worktree', 'add', '--detach', cwd]);
  }
  expect(cli(cwd, 'init')).toMatchObject({ kind: 'clean', stdout: 'initialized\n' });
  const p = unwrap(checkActiveProject(cwd));
  expect(p.storeDir).toBe(join(root, NAMES.gitDir, NAMES.gitStoreDir));
  expect(existsSync(join(p.storeDir, NAMES.curationDir, `curation${NAMES.databaseSuffix}`))).toBe(true);
  writeSession(cwd, SESSION, turn(cwd, 1));
  expect(runBuiltHook(cwd, 'Stop', SESSION)).toMatchObject({ kind: 'clean', stdout: '' });
  expect(await waitFor(() => {
    const page = readEvents(p, SESSION, { limit: 10 });
    return page.ok && page.value.lastSeq === 2 && !existsSync(join(p.storeDir, NAMES.archiveDir, NAMES.workerPid));
  }, 10_000)).toBe(true);
  expect(cli(cwd, 'recall', 'search', 'question')).toMatchObject({
    kind: 'clean', stdout: expect.stringContaining(`${SESSION.slice(0, 8)}#1`),
  });
  const report = cli(cwd, 'doctor');
  expect(report).toMatchObject({ kind: 'clean', stderr: '' });
  expect(archiveReport(report.stdout)).toMatchObject({ fts5: 'ok', untrusted: [], hooks: { missing: [], foreign: [] } });
  expect(report.stdout).not.toContain(LEGACY_NOTE);
  expect(cli(cwd, 'uninstall')).toMatchObject({ kind: 'clean', stdout: 'uninstalled\n' });
  expect(existsSync(join(p.storeDir, NAMES.project))).toBe(true);
  expect(readSettings(root)['hooks']).toBeUndefined();
  expect(cli(cwd, 'uninstall', '--purge')).toMatchObject({
    kind: 'clean', stdout: `Remove the store ${p.storeDir}\nuninstalled and purged\n`,
  });
  expect(existsSync(p.storeDir)).toBe(false);
  expect(existsSync(join(root, NAMES.gitDir, NAMES.anchor))).toBe(false);
  expect(existsSync(join(cwd, NAMES.dataDir))).toBe(false);
}, 100_000);

it('prints a size that it could not count as unknown and never as zero', () => {
  const root = fresh(false);
  cli(root, 'init');
  const run = spawnWithStdin(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'doctor'], {
    input: '', cwd: root, env: { ...process.env, HOME: '', [NAMES.claudeConfigDirEnv]: '' },
  });
  const text = run.kind === 'clean' ? run.stdout : '';
  const report = archiveReport(text) as { capture: { uncapturedBytes: unknown } };
  expect(report.capture.uncapturedBytes).toEqual({ kind: 'unknown' });
});

it('refuses a hook command from a folder under the project and writes nothing', async () => {
  const root = fresh(false);
  const inside = join(root, 'cli.js');
  writeFileSync(inside, '');
  chmodSync(inside, 0o644);
  const before = snapshot(root);
  const run = await runInit({ ...context(root), entry: inside });
  expect(run).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^BAD_INPUT: /u)] });
  expect(snapshot(root)).toEqual(before);
});
