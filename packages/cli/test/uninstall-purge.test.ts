import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { checkActiveProject } from '@internal/archive';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { listProject, readMachineFile, setEntry } from '../../archive/src/install/machine-file.js';
import { checkActiveProject as checkedHere } from '../../archive/src/project.js';
import { newHome } from '../../../tests/helpers/agent-server.js';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runInit } from '../src/commands/init.js';
import { runUninstall } from '../src/commands/uninstall.js';
import { registry } from '../src/registry.js';
import type { Registration } from '../src/registry.js';

const RECALL_NOTE = `The MCP entry can still be there. To remove it, run in this project: claude mcp remove ${NAMES.mcpServer} -s local`;
const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const archiveRegistration = (() => {
  const first = registry[0];
  if (first === undefined) throw new Error('The archive registration is missing');
  return first;
})();

interface Call { readonly name: string; readonly projectFile: boolean }

/** A second module whose purge step is a stub. It records whether `project.json` still existed at its call. */
function participant(
  name: Registration['name'], calls: Call[], outcome: () => Result<void>,
): Registration {
  return {
    ...archiveRegistration,
    name,
    handlers: [],
    purge: {
      purge: (p: ProjectRef) => {
        calls.push({ name, projectFile: existsSync(join(p.storeDir, NAMES.project)) });
        return outcome();
      },
    },
  };
}

async function initialized(git: boolean, extra: readonly Registration[] = []) {
  const root = emptyRoot(git);
  roots.push(root);
  const context = { cwd: root, node: process.execPath, entry: bin, registry: [archiveRegistration, ...extra] };
  expect(await runInit(context)).toMatchObject({ exitCode: 0, stdout: ['initialized', expect.stringContaining('Recall works through the CLI only')] });
  return { root, context, storeDir: unwrap(checkActiveProject(root)).storeDir };
}

it('calls the purge step of every participant first, while project.json still exists, then removes the data folder', async () => {
  const calls: Call[] = [];
  const first = participant(NAMES.archiveDir, calls, () => ok(undefined));
  const second = participant(NAMES.curationDir, calls, () => ok(undefined));
  const { root, context, storeDir } = await initialized(true, [second]);
  const run = await runUninstall({ ...context, registry: [first, second] }, { purge: true });
  expect(run).toEqual({ exitCode: 0, stdout: ['uninstalled and purged', RECALL_NOTE], stderr: [] });
  expect(calls).toEqual([
    { name: NAMES.archiveDir, projectFile: true }, { name: NAMES.curationDir, projectFile: true },
  ]);
  expect(existsSync(storeDir)).toBe(false);
  expect(existsSync(join(root, NAMES.gitDir, NAMES.anchor))).toBe(false);
});

it.each([false, true])('names the full path of the store before it removes it (older store in use: %s)', async older => {
  const { root, context, storeDir } = await initialized(true);
  const legacy = join(root, NAMES.dataDir);
  // The common store is gone. The store in the project folder has the id of the Git anchor, so it becomes the active one.
  if (older) renameSync(storeDir, legacy);
  const active = older ? legacy : storeDir;
  expect(unwrap(checkActiveProject(root)).storeDir).toBe(active);
  const seen: { readonly line: string; readonly present: boolean }[] = [];
  const progress = (line: string) => { seen.push({ line, present: existsSync(join(active, NAMES.project)) }); };
  expect(await runUninstall({ ...context, progress }, { purge: true })).toMatchObject({ exitCode: 0 });
  expect(seen).toEqual([{ line: `Remove the store ${active}`, present: true }]);
  expect(existsSync(active)).toBe(false);
});

it('goes on to the next participant after the archive step returns ok, in a project with no Git', async () => {
  const calls: Call[] = [];
  const empty = participant(NAMES.curationDir, calls, () => ok(undefined));
  const { root, context } = await initialized(false, [empty]);
  const run = await runUninstall({ ...context, registry: [archiveRegistration, empty] }, { purge: true });
  expect(run).toMatchObject({ exitCode: 0, stderr: [] });
  expect(calls).toHaveLength(1);
  expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
});

it('stops at the first participant that cannot remove its data, reports its code and deletes nothing', async () => {
  const calls: Call[] = [];
  const failing = participant(NAMES.curationDir, calls, () => err('IO_ERROR'));
  const after = participant(NAMES.archiveDir, calls, () => ok(undefined));
  const { root, context, storeDir } = await initialized(true, [failing]);
  // The purge locks create two empty lock files before any participant runs. Nothing else may change.
  const skip = [join(NAMES.archiveDir, NAMES.lock), join(NAMES.archiveDir, NAMES.maintenanceLock)];
  const before = snapshot(root, [NAMES.gitDir]);
  const storeBefore = snapshot(storeDir, skip);
  const run = await runUninstall({ ...context, registry: [failing, after] }, { purge: true });
  expect(run).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^IO_ERROR: [^\n]+$/u)] });
  // The participant after the failing one never ran. The data folder, the anchor and the settings are as they were.
  expect(calls.map(call => call.name)).toEqual([NAMES.curationDir]);
  expect(snapshot(root, [NAMES.gitDir])).toEqual(before);
  expect(snapshot(storeDir, skip)).toEqual(storeBefore);
  expect(existsSync(join(root, NAMES.gitDir, NAMES.anchor))).toBe(true);
  expect(unwrap(checkActiveProject(root)).root).toBe(root);
  // Once the participant can remove its data, the same command completes with no manual step.
  const fixed = participant(NAMES.curationDir, calls, () => ok(undefined));
  const again = await runUninstall({ ...context, registry: [fixed, after] }, { purge: true });
  expect(again).toMatchObject({ exitCode: 0 });
  expect(existsSync(storeDir)).toBe(false);
});

it('gives the code of a participant that fails with a code of its own and leaves the hook entries in place', async () => {
  const failing = participant(NAMES.curationDir, [], () => err('UNTRUSTED_FILE'));
  const { root, context } = await initialized(false, [failing]);
  const run = await runUninstall({ ...context, registry: [archiveRegistration, failing] }, { purge: true });
  expect(run.stderr[0]).toMatch(/^UNTRUSTED_FILE: /u);
  expect(readFileSync(join(root, NAMES.claudeDir, NAMES.settingsLocal), 'utf8')).toContain('hook');
  expect(existsSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.install))).toBe(true);
});

it('refuses a purge in a project folder that other users can write, before any participant or hook change', async () => {
  const calls: Call[] = [];
  const stub = participant(NAMES.curationDir, calls, () => ok(undefined));
  const { root, context } = await initialized(false, [stub]);
  const settings = join(root, NAMES.claudeDir, NAMES.settingsLocal);
  const settingsBytes = readFileSync(settings);
  expect(settingsBytes.toString('utf8')).toContain('hook');
  chmodSync(root, 0o777);
  const before = snapshot(root);
  const run = await runUninstall({ ...context, registry: [archiveRegistration, stub] }, { purge: true });
  expect(run).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^UNTRUSTED_FILE: [^\n]+$/u)] });
  // No participant ran. The hook entries, the settings and the data folder are byte-identical.
  expect(calls).toEqual([]);
  expect(readFileSync(settings).equals(settingsBytes)).toBe(true);
  expect(snapshot(root)).toEqual(before);
  expect(unwrap(checkActiveProject(root)).root).toBe(root);
  // Once the folder is private again, the same command completes with no manual step.
  chmodSync(root, 0o700);
  const again = await runUninstall({ ...context, registry: [archiveRegistration, stub] }, { purge: true });
  expect(again).toMatchObject({ exitCode: 0, stdout: ['uninstalled and purged', RECALL_NOTE] });
  expect(calls).toHaveLength(1);
  expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
});

it('refuses a purge in a git folder that other users can write, before any participant or hook change', async () => {
  const calls: Call[] = [];
  const stub = participant(NAMES.curationDir, calls, () => ok(undefined));
  const { root, context } = await initialized(true, [stub]);
  const gitDir = join(root, NAMES.gitDir);
  chmodSync(gitDir, 0o777);
  const before = snapshot(root);
  const run = await runUninstall({ ...context, registry: [archiveRegistration, stub] }, { purge: true });
  expect(run).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^UNTRUSTED_FILE: [^\n]+$/u)] });
  expect(calls).toEqual([]);
  expect(snapshot(root)).toEqual(before);
  expect(existsSync(join(gitDir, NAMES.anchor))).toBe(true);
});

it.each([
  ['the project folder', '775', ''], ['the project folder', '1777', ''],
  ['the git folder', '775', NAMES.gitDir], ['the git folder', '1777', NAMES.gitDir],
])('completes a purge when %s has the mode %s', async (_label, mode, folder) => {
  const calls: Call[] = [];
  const stub = participant(NAMES.curationDir, calls, () => ok(undefined));
  const { root, context, storeDir } = await initialized(true, [stub]);
  chmodSync(join(root, folder), parseInt(mode, 8));
  const run = await runUninstall({ ...context, registry: [archiveRegistration, stub] }, { purge: true });
  expect(run).toMatchObject({ exitCode: 0, stdout: ['uninstalled and purged', RECALL_NOTE] });
  expect(calls).toHaveLength(1);
  expect(existsSync(storeDir)).toBe(false);
});

const MISSES = '{"v":1,"count":3,"last":"2026-12-30T10:00:00.000Z"}\n';
const missesFile = (storeDir: string) => join(storeDir, NAMES.archiveDir, NAMES.hookMisses);

it.each([false, true])('removes the count of the hook events with no session path (purge: %s)', async purge => {
  const { context, storeDir } = await initialized(true);
  writeFileSync(missesFile(storeDir), MISSES, { mode: 0o600 });

  expect(await runUninstall(context, { purge })).toMatchObject({ exitCode: 0, stderr: [] });
  expect(existsSync(missesFile(storeDir))).toBe(false);
  // A plain uninstall keeps the rest of the store.
  expect(existsSync(join(storeDir, NAMES.project))).toBe(!purge);
});

/** Each way makes a count file that fails its checks. */
const FAILING_COUNTS: Readonly<Record<string, (path: string, root: string) => void>> = {
  'does not parse': path => writeFileSync(path, 'not JSON', { mode: 0o600 }),
  'has another mode': path => { writeFileSync(path, MISSES); chmodSync(path, 0o644); },
  'is a link': (path, root) => {
    const target = join(root, 'elsewhere.json');
    writeFileSync(target, MISSES, { mode: 0o600 });
    symlinkSync(target, path);
  },
};

it.each(Object.keys(FAILING_COUNTS))('leaves a count file that %s, and uninstalls', async form => {
  const { root, context, storeDir } = await initialized(true);
  FAILING_COUNTS[form]?.(missesFile(storeDir), root);

  expect(await runUninstall(context, { purge: false })).toEqual({ exitCode: 0, stdout: ['uninstalled', RECALL_NOTE], stderr: [] });
  expect(lstatSync(missesFile(storeDir), { throwIfNoEntry: false })).toBeDefined();
});

it('refuses a purge with a count file behind a link, as with each link in the store', async () => {
  const { root, context, storeDir } = await initialized(true);
  FAILING_COUNTS['is a link']?.(missesFile(storeDir), root);

  expect(await runUninstall(context, { purge: true })).toMatchObject({
    exitCode: 1, stderr: [expect.stringMatching(/^UNTRUSTED_FILE:/u)],
  });
  expect(existsSync(join(storeDir, NAMES.project))).toBe(true);
});

/** A participant whose purge step stands for a worker that lists the project again while the data goes. */
async function purgeWithWorker(git: boolean, after: (home: string) => void = () => undefined) {
  const home = newHome();
  roots.push(home);
  // The list takes only a project that its own module checked.
  const list = (root: string) => listProject(unwrap(checkedHere(root)), home);
  const listAgain = ({ root }: ProjectRef): Result<void> => {
    // A listing that fails is the worker's own, and it does not stop the purge.
    list(root);
    after(home);
    return ok(undefined);
  };
  const worker: Registration = { ...participant(NAMES.curationDir, [], () => ok(undefined)), purge: { purge: listAgain } };
  const { context, storeDir, root } = await initialized(git, [worker]);
  unwrap(list(root));
  const run = () => runUninstall({ ...context, env: { HOME: home, PATH: '' } }, { purge: true });
  return { home, storeDir, run };
}

it('takes the project off the list again before the data goes, after a worker listed it during the purge', async () => {
  const { home, storeDir, run } = await purgeWithWorker(true);
  expect(await run()).toEqual({ exitCode: 0, stdout: ['uninstalled and purged', RECALL_NOTE], stderr: [] });
  expect([existsSync(storeDir), unwrap(readMachineFile(home))]).toEqual([false, expect.objectContaining({
    state: 'valid', file: expect.objectContaining({ projects: [] }),
  })]);
});

it('shows each note of the two removals from the list one time', async () => {
  const { home, run } = await purgeWithWorker(true);
  const changed = join(home, 'changed.json');
  const own = join(home, 'own.json');
  writeFileSync(changed, '{"mcpServers":{"archive":{"command":"mine"}}}', { mode: 0o600 });
  // The first removal drops the row of the changed entry. The row that can not be removed gives its note in both.
  unwrap(setEntry({ agent: 'kimi-code', kind: 'mcp', way: 'insert', file: changed, text: '{"command":"ours"}', backup: null }, home));
  unwrap(setEntry({ agent: 'copilot-cli', kind: 'hook', way: 'file', file: own, text: '{}', backup: null }, home));
  expect(await run()).toEqual({ exitCode: 0, stderr: [], stdout: [
    'uninstalled and purged', RECALL_NOTE, `The MCP entry of Kimi Code in ${changed} was changed, so it stays.`,
    `The start hook of Copilot CLI in ${own} can not be removed now, so it stays.`,
  ] });
});

it('keeps the data when the second removal from the list fails', async () => {
  // Another writer holds the lock of the list: it can be read, and it can not be changed.
  let held: DatabaseSync | undefined;
  const { storeDir, run } = await purgeWithWorker(true, home => {
    held = new DatabaseSync(join(home, NAMES.machineDir, NAMES.nonGitInstallLock));
    held.exec('BEGIN EXCLUSIVE');
  });
  try {
    expect(await run()).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^LOCK_BUSY: /u)] });
  } finally {
    held?.close();
  }
  expect(existsSync(join(storeDir, NAMES.project))).toBe(true);
});

it('does not call a participant for an uninstall without --purge', async () => {
  const calls: Call[] = [];
  const stub = participant(NAMES.curationDir, calls, () => ok(undefined));
  const { root, context } = await initialized(false, [stub]);
  const run = await runUninstall({ ...context, registry: [archiveRegistration, stub] }, { purge: false });
  expect(run).toEqual({ exitCode: 0, stdout: ['uninstalled', RECALL_NOTE], stderr: [] });
  expect(calls).toEqual([]);
  expect(existsSync(join(root, NAMES.dataDir, NAMES.project))).toBe(true);
});
