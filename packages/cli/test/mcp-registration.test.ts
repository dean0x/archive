import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { envWithoutClaude, installFakeClaude } from '../../../tests/helpers/fake-claude.js';
import type { FakeClaude } from '../../../tests/helpers/fake-claude.js';
import { builtBin, runBuiltCommand } from '../../../tests/helpers/built-bin.js';
import { runGit } from '../../../tests/helpers/git.js';
import { runInit } from '../src/commands/init.js';
import { runUninstall } from '../src/commands/uninstall.js';
import { registry } from '../src/registry.js';

const bin = builtBin;
const NAME = NAMES.mcpServer;
const roots: string[] = [];
let fake: FakeClaude;

beforeEach(() => {
  fake = installFakeClaude();
  // The doctor reads the process environment, so the whole file runs with the fake first on PATH.
  vi.stubEnv('PATH', fake.env['PATH']);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fake.dispose();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fresh(git = false): string {
  const root = emptyRoot(git);
  roots.push(root);
  return root;
}

const context = (cwd: string) => ({ cwd, node: process.execPath, entry: bin, registry });
const ours = { command: process.execPath, args: [realpathSync(bin), 'mcp'] };
const verbs = () => fake.calls().map(call => call.argv[1]);
const settingsPath = (root: string) => join(root, NAMES.claudeDir, NAMES.settingsLocal);

/**
 * The doctor takes the hook command from its own process, so it runs as the built bin does, with this PATH. It prints
 * one report per module; the archive report comes first and ends where the curation report starts.
 */
function doctorRecall(root: string): unknown {
  const run = runBuiltCommand(root, 'doctor');
  const text = run.kind === 'clean' ? run.stdout : '';
  const [archive = ''] = text.split(`\n${NAMES.curationDir}: `);
  return (JSON.parse(archive.slice(NAMES.archiveDir.length + 2)) as { recall: unknown }).recall;
}

describe('init', () => {
  it('registers the recall server in the local scope and adds nothing on a second run', async () => {
    const root = fresh();
    expect(await runInit(context(root))).toMatchObject({ exitCode: 0, stdout: ['initialized'], stderr: [] });
    expect(fake.entries(root)[NAME]).toMatchObject(ours);
    expect(await runInit(context(root))).toMatchObject({ exitCode: 0, stdout: ['already initialized'] });
    expect(verbs()).toEqual(['get', 'add', 'get']);
    expect(doctorRecall(root)).toEqual({ mcp: 'registered', cliOnly: false });
  });

  it('writes no .mcp.json and no approval key', async () => {
    const root = fresh();
    await runInit(context(root));
    expect(existsSync(join(root, '.mcp.json'))).toBe(false);
    expect(readFileSync(settingsPath(root), 'utf8')).not.toContain('enabledMcpjsonServers');
  });

  it('runs claude at the main checkout when init runs in a linked worktree', async () => {
    const root = fresh(true);
    runGit(root, ['commit', '--allow-empty', '-m', 'fixture']);
    const worktree = realpathSync(mkdtempSync(join(homedir(), 'worktree-')));
    roots.push(worktree);
    runGit(root, ['worktree', 'add', '-b', 'linked', worktree]);
    expect(await runInit(context(worktree))).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
    expect(fake.calls().every(call => call.cwd === root)).toBe(true);
    expect(fake.entries(root)[NAME]).toMatchObject(ours);
    expect(existsSync(settingsPath(root))).toBe(true);
    expect(existsSync(settingsPath(worktree))).toBe(false);
  });

  it('replaces its hooks and MCP entry after the Node path changes', async () => {
    const root = fresh();
    const node = join(fake.dir, 'other-node');
    symlinkSync(process.execPath, node);
    await runInit(context(root));
    const settings = JSON.parse(readFileSync(settingsPath(root), 'utf8')) as { hooks: Record<string, { hooks: { command: string; type: string }[] }[]> };
    const foreign = `'${process.execPath}' '${bin}.other' hook Stop`;
    settings.hooks['Stop']?.push({ hooks: [{ command: foreign, type: 'command' }] });
    writeFileSync(settingsPath(root), JSON.stringify(settings));
    const next = { ...context(root), node };
    expect(await runInit(next)).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
    const hooks = (JSON.parse(readFileSync(settingsPath(root), 'utf8')) as typeof settings).hooks;
    for (const [event, groups] of Object.entries(hooks)) {
      const commands = groups.flatMap(group => group.hooks.map(hook => hook.command));
      expect(commands).toEqual(event === 'Stop' ? [foreign, `'${node}' '${ours.args[0]}' hook Stop`] : [`'${node}' '${ours.args[0]}' hook ${event}`]);
    }
    expect(fake.entries(root)).toEqual({ [NAME]: expect.objectContaining({ command: node, args: ours.args }) });
    expect(verbs()).toEqual(['get', 'add', 'get', 'remove', 'add']);
    expect(await runInit(next)).toMatchObject({ exitCode: 0, stdout: ['already initialized'] });
  });

  it('keeps an entry with our name and another command, and reports it', async () => {
    const root = fresh();
    fake.seed(root, NAME, { command: '/usr/bin/true', args: [] });
    const run = await runInit(context(root));
    expect(run).toMatchObject({ exitCode: 0, stderr: [], stdout: ['initialized', expect.stringContaining('not ours')] });
    expect(verbs()).toEqual(['get']);
    expect(fake.entries(root)[NAME]).toMatchObject({ command: '/usr/bin/true' });
    expect(doctorRecall(root)).toEqual({ mcp: 'foreign', cliOnly: true });
  });

  it('keeps the entry after its command was replaced since the first init', async () => {
    const root = fresh();
    await runInit(context(root));
    fake.seed(root, NAME, { command: '/usr/bin/true', args: [`${bin}.other`, 'mcp'] });
    const run = await runInit(context(root));
    expect(run).toMatchObject({ exitCode: 0, stdout: ['already initialized', expect.stringContaining('not ours')] });
    expect(fake.entries(root)[NAME]).toMatchObject({ command: '/usr/bin/true' });
  });

  it('succeeds with no claude binary, and the doctor reports CLI only recall', async () => {
    const root = fresh();
    vi.stubEnv('PATH', envWithoutClaude()['PATH']);
    expect(await runInit(context(root))).toMatchObject({
      exitCode: 0, stdout: ['initialized', expect.stringMatching(/claude command is not on PATH.*run the same command again/u)], stderr: [],
    });
    expect(existsSync(join(root, '.mcp.json'))).toBe(false);
    expect(readFileSync(settingsPath(root), 'utf8')).not.toContain('enabledMcpjsonServers');
    expect(doctorRecall(root)).toEqual({ mcp: 'unavailable', cliOnly: true });
  });

  it('succeeds in a Git project with no claude binary, writes the hooks, and says which program the lessons will use', async () => {
    const root = fresh(true);
    vi.stubEnv('PATH', envWithoutClaude()['PATH']);
    const line = 'Lessons will use Claude Code (Anthropic) when it is signed in.';
    const run = await runInit(context(root));
    expect(run).toMatchObject({
      exitCode: 0, stderr: [], stdout: ['initialized', line, expect.stringContaining('claude command is not on PATH')],
    });
    expect(readFileSync(settingsPath(root), 'utf8')).toContain(' hook SessionStart');
    expect(runBuiltCommand(root, 'curation', 'status').stdout.toString()).toContain(
      '\ncurator: none yet. Lessons wait for Claude Code (Anthropic) to be signed in.\n');
    // The line stays while no program is there.
    expect(await runInit(context(root))).toMatchObject({ exitCode: 0, stdout: ['already initialized', line, expect.any(String)] });
    vi.stubEnv('PATH', fake.env['PATH']);
    // The hooks were written already, so the run only sets the program and the recall server.
    expect(await runInit(context(root))).toMatchObject({ exitCode: 0, stdout: ['already initialized'], stderr: [] });
    expect(fake.entries(root)[NAME]).toMatchObject(ours);
  });

  it('succeeds when the add fails, and the doctor reports CLI only recall', async () => {
    const root = fresh();
    fake.mode({ addFails: true });
    expect(await runInit(context(root))).toMatchObject({ exitCode: 0, stdout: ['initialized'], stderr: [] });
    expect(doctorRecall(root)).toEqual({ mcp: 'absent', cliOnly: true });
  });

  it('registers on a later run when the first run had no claude', async () => {
    const root = fresh();
    fake.mode({ addFails: true });
    await runInit(context(root));
    fake.mode({});
    expect(await runInit(context(root))).toMatchObject({ exitCode: 0, stdout: ['already initialized'] });
    expect(fake.entries(root)[NAME]).toMatchObject(ours);
  });
});

describe('uninstall', () => {
  it.each([false, true])('removes the entry that is ours and keeps the settings of the user (purge: %s)', async purge => {
    const root = fresh();
    await runInit(context(root));
    const run = await runUninstall(context(root), { purge });
    expect(run).toMatchObject({ exitCode: 0, stdout: [purge ? 'uninstalled and purged' : 'uninstalled'], stderr: [] });
    expect(fake.calls().at(-1)?.argv).toEqual(['mcp', 'remove', NAME, '-s', 'local']);
    expect(fake.entries(root)).toEqual({});
  });

  it.each([false, true])('keeps an entry whose command was replaced and says so (purge: %s)', async purge => {
    const root = fresh();
    await runInit(context(root));
    fake.seed(root, NAME, { command: '/usr/bin/true', args: [`${bin}.other`, 'mcp'] });
    const run = await runUninstall(context(root), { purge });
    expect(run).toMatchObject({ exitCode: 0, stdout: [expect.stringMatching(/^uninstalled/u), expect.stringContaining('not ours')] });
    expect(verbs().filter(verb => verb === 'remove')).toEqual([]);
    expect(fake.entries(root)[NAME]).toMatchObject({ command: '/usr/bin/true' });
  });

  it('removes the entry for the whole repo when it runs in a linked worktree', async () => {
    const root = fresh(true);
    runGit(root, ['commit', '--allow-empty', '-m', 'fixture']);
    const worktree = realpathSync(mkdtempSync(join(homedir(), 'worktree-')));
    roots.push(worktree);
    runGit(root, ['worktree', 'add', '-b', 'linked', worktree]);
    await runInit(context(root));
    expect(await runUninstall(context(worktree), { purge: false })).toMatchObject({ exitCode: 0, stdout: ['uninstalled'] });
    expect(fake.entries(root)).toEqual({});
    expect(fake.calls().every(call => call.cwd === root)).toBe(true);
  });

  it('succeeds with no claude binary and leaves the project uninstalled', async () => {
    const root = fresh();
    await runInit(context(root));
    vi.stubEnv('PATH', envWithoutClaude()['PATH']);
    expect(await runUninstall(context(root), { purge: false })).toMatchObject({ exitCode: 0, stdout: [
      'uninstalled', `The MCP entry can still be there. To remove it, run in this project: claude mcp remove ${NAME} -s local`,
    ] });
  });

  it.each([false, true])('gives IO_ERROR when claude cannot remove our own entry, keeps the entry and the data, and a new run finishes (purge: %s)', async purge => {
    const root = fresh();
    await runInit(context(root));
    fake.mode({ removeFails: true });
    const failed = await runUninstall(context(root), { purge });
    expect(failed).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^IO_ERROR: /u)] });
    expect(fake.entries(root)[NAME]).toMatchObject(ours);
    expect(existsSync(join(root, NAMES.dataDir, NAMES.project))).toBe(true);
    fake.mode({});
    expect(await runUninstall(context(root), { purge })).toMatchObject({ exitCode: 0, stdout: [purge ? 'uninstalled and purged' : 'uninstalled'] });
    expect(fake.entries(root)).toEqual({});
    expect(existsSync(join(root, NAMES.dataDir))).toBe(!purge);
  });
});
