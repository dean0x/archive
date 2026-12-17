import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ERROR_MESSAGES, NAMES } from '@internal/contract';
import type { ErrorCode, ProjectRef } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { checkActiveProject } from '../../archive/src/project.js';
import { search, show } from '../../archive/src/recall/engine.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../../archive/src/mcp/server.js';
import { MAX_LINE_BYTES } from '../../archive/src/mcp/frames.js';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { runGit } from '../../../tests/helpers/git.js';
import { call, chunked, collect, initialize, line, ping, toolResult } from '../../../tests/helpers/mcp-wire.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runMcpCommand } from '../src/commands/mcp.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function captured(): { readonly root: string; readonly p: ProjectRef } {
  const root = initializedRoot(true);
  roots.push(root);
  const p = unwrap(checkActiveProject(root));
  captureIndexed(p, SESSION, [
    { text: 'the migration failed on the staging database', kind: 'tool_result', tool: 'Bash' },
    { text: 'second turn about the rollback plan', kind: 'assistant' },
  ], { git_branch: 'main' });
  return { root, p };
}

/** Run the built bin the way Claude Code does: stdin holds the messages and the project comes from the environment. */
function server(cwd: string, projectDir: string | undefined, input: string) {
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'], HOME: process.env['HOME'] };
  if (projectDir !== undefined) env[NAMES.claudeProjectDirEnv] = projectDir;
  const run = spawnWithStdin(process.execPath, [bin, 'mcp'], { input, cwd, env });
  if (run.kind === 'harness-error') throw run.error;
  return run;
}

const refusal = (code: ErrorCode) => ({ exitCode: 1, stdout: [], stderr: [`${code}: ${ERROR_MESSAGES[code]}`] });
const lines = (text: string) => text.split('\n').filter(part => part !== '').map(part => JSON.parse(part) as unknown);

it('serves the project of CLAUDE_PROJECT_DIR and not the folder it runs in', () => {
  const { root, p } = captured();
  const elsewhere = emptyRoot(false);
  roots.push(elsewhere);
  const run = server(elsewhere, root, [
    line(initialize(SUPPORTED_PROTOCOL_VERSIONS[0])),
    line({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    line(call(2, 'search', { query: 'migration staging' })),
    line(call(3, 'show', { citation: `${SESSION.slice(0, 8)}#2`, context: 1 })),
  ].join(''));
  expect(run).toMatchObject({ kind: 'clean', stderr: '' });
  const replies = lines(run.stdout);
  expect(replies).toHaveLength(3);
  expect(toolResult(replies[1]).text).toBe(unwrap(search(p, { query: 'migration staging' })));
  expect(toolResult(replies[2]).text).toBe(unwrap(show(p, { citation: `${SESSION.slice(0, 8)}#2`, context: 1 })));
});

it('does not use the working folder when the environment names no project', () => {
  const { root } = captured();
  const run = server(root, undefined, line(ping(1)));
  expect(run).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: `NOT_A_PROJECT: ${ERROR_MESSAGES.NOT_A_PROJECT}\n` });
});

it('writes only protocol messages to stdout, refuses a line over 64 KB once, and exits 0 at the end of input', () => {
  const { root } = captured();
  const run = server(root, root, [
    line(initialize('2025-06-18')),
    `${'x'.repeat(MAX_LINE_BYTES + 1)}\n`,
    line(ping(5)),
  ].join(''));
  expect(run).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(lines(run.stdout)).toEqual([
    expect.objectContaining({ id: 1, result: expect.objectContaining({ protocolVersion: '2025-06-18' }) }),
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    { jsonrpc: '2.0', id: 5, result: {} },
  ]);
  expect(run.stdout).not.toContain('xxxxxxxx');
});

it('exits 0 at once when the input is empty', () => {
  const { root } = captured();
  expect(server(root, root, '')).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
});

it.each([
  ['no project folder', () => emptyRoot(false), 'NOT_A_PROJECT'],
  ['a data folder that git does not ignore', () => {
    const root = initializedRoot(true);
    rmSync(join(root, NAMES.dataDir, NAMES.ignoreFile));
    return root;
  }, 'NOT_IGNORED'],
  ['a data file that git tracks', () => {
    const root = initializedRoot(true);
    runGit(root, ['add', '-f', join(NAMES.dataDir, NAMES.project)]);
    return root;
  }, 'TRACKED_FILES'],
  ['an anchor of another project', () => {
    const root = initializedRoot(true);
    writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), '12345678-1234-4234-8234-123456789def\n');
    return root;
  }, 'NOT_ACTIVE'],
] as const)('refuses to start for %s with its code, writes nothing and changes nothing', async (_name, make, code) => {
  const root = make();
  roots.push(root);
  const before = snapshot(root, [NAMES.gitDir]);
  const output = new PassThrough();
  const written = collect(output);
  const outcome = await runMcpCommand([], { env: { [NAMES.claudeProjectDirEnv]: root }, input: chunked([line(ping(1))]), output });
  expect(outcome).toEqual(refusal(code));
  expect(written()).toEqual([]);
  expect(snapshot(root, [NAMES.gitDir])).toEqual(before);
});

it.each([
  ['an empty project folder name', { [NAMES.claudeProjectDirEnv]: '' }, [], 'NOT_A_PROJECT'],
  ['a relative project folder name', { [NAMES.claudeProjectDirEnv]: 'relative/folder' }, [], 'NOT_A_PROJECT'],
  ['an argument', { [NAMES.claudeProjectDirEnv]: '/' }, ['extra'], 'BAD_INPUT'],
] as const)('refuses to start for %s', async (_name, env, args, code) => {
  const outcome = await runMcpCommand(args, { env, input: chunked([]), output: new PassThrough() });
  expect(outcome).toEqual(refusal(code));
});

