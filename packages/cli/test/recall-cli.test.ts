import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_MESSAGES, NAMES } from '@internal/contract';
import type { ErrorCode, ProjectRef } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { writeCache } from '../../archive/src/agents/cache.js';
import { coverAllAgents } from '../../archive/src/agents/decision.js';
import { raiseWake } from '../../archive/src/agents/wake.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { search, show } from '../../archive/src/recall/engine.js';
import { DELETED } from '../../archive/src/recall/render.js';
import { activeTable } from '../../../tests/helpers/agent-server.js';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { runGit } from '../../../tests/helpers/git.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { appendFixtureTombstone } from '../../../tests/helpers/record-fixture.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runRecallCommand } from '../src/commands/recall.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function captured(git = true): { readonly root: string; readonly p: ProjectRef } {
  const root = initializedRoot(git);
  roots.push(root);
  const p = unwrap(checkActiveProject(root));
  captureIndexed(p, SESSION, [
    { text: 'the migration failed on the staging database', kind: 'tool_result', tool: 'Bash' },
    { text: 'second turn about the rollback plan', kind: 'assistant' },
    'third turn',
  ], { git_branch: 'main' });
  return { root, p };
}

/** Run the built bin the way the model does through Bash: no stdin, and no flag that hides Node warnings. */
function cli(cwd: string, ...args: string[]) {
  const run = spawnWithStdin(process.execPath, [bin, ...args], { input: '', cwd });
  if (run.kind === 'harness-error') throw run.error;
  return run;
}

const refusal = (code: ErrorCode) => ({ exitCode: 1, stdout: [], stderr: [`${code}: ${ERROR_MESSAGES[code]}`] });

it('prints the search result in the shared output form with nothing on stderr and changes no file', () => {
  const { root, p } = captured();
  const before = snapshot(root, [NAMES.gitDir]);

  const run = cli(root, 'recall', 'search', 'migration', 'staging');

  expect(run).toMatchObject({ kind: 'clean', stderr: '' });
  expect(run.stdout).toBe(`${unwrap(search(p, { query: 'migration staging' }))}\n`);
  expect(run.stdout).toContain('<recalled-text>');
  expect(snapshot(root, [NAMES.gitDir])).toEqual(before);
});

it('passes the options to the engine: limit, dates and kinds', () => {
  const { root, p } = captured();
  const run = cli(root, 'recall', 'search', '--kind', 'assistant', '--since', '2026-12-01', '--until', '2026-12-31', '--limit', '1', 'turn');
  expect(run).toMatchObject({ kind: 'clean', stderr: '' });
  expect(run.stdout).toBe(`${unwrap(search(p, { query: 'turn', kinds: ['assistant'], since: '2026-12-01', until: '2026-12-31', limit: 1 }))}\n`);
  expect(run.stdout).toContain('second turn about the rollback plan');
  expect(run.stdout).not.toContain('third turn');
});

it('prints a citation and its neighbours in the shared output form', () => {
  const { root, p } = captured();
  const run = cli(root, 'recall', 'show', `${SESSION.slice(0, 8)}#2`, '--context', '2');
  expect(run).toMatchObject({ kind: 'clean', stderr: '' });
  expect(run.stdout).toBe(`${unwrap(show(p, { citation: `${SESSION.slice(0, 8)}#2`, context: 2 }))}\n`);
  expect(run.stdout.match(/^\[2026-12-14 \| /gmu)).toHaveLength(3);
});

it('says so on stdout when nothing matches and exits 0', () => {
  const { root } = captured();
  expect(cli(root, 'recall', 'search', 'zzznomatch')).toMatchObject({ kind: 'clean', stdout: 'No results.\n', stderr: '' });
});

it('finds the project from a subfolder of its root', () => {
  const { root, p } = captured();
  const sub = join(root, 'sub');
  mkdirSync(sub);
  const run = cli(sub, 'recall', 'search', 'rollback');
  expect(run).toMatchObject({ kind: 'clean', stderr: '' });
  expect(run.stdout).toBe(`${unwrap(search(p, { query: 'rollback' }))}\n`);
});

it('prints the fixed line for the citation of a forgotten session and finds none of its text', () => {
  const { root, p } = captured();
  unwrap(appendFixtureTombstone(p, { n: 1, session_id: SESSION, deleted_at: '2026-12-15T00:00:00Z', reason: 'forget' }));
  expect(cli(root, 'recall', 'show', `${SESSION}#1`)).toMatchObject({ kind: 'clean', stdout: `${DELETED}\n`, stderr: '' });
  expect(cli(root, 'recall', 'search', 'migration')).toMatchObject({ kind: 'clean', stdout: 'No results.\n', stderr: '' });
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
] as const)('refuses %s with its code and changes nothing', async (_name, make, code) => {
  const root = make();
  roots.push(root);
  const before = snapshot(root, [NAMES.gitDir]);
  for (const args of [['search', 'anything'], ['show', `${SESSION}#1`]]) {
    expect(await runRecallCommand(args, { cwd: root })).toEqual(refusal(code));
  }
  expect(snapshot(root, [NAMES.gitDir])).toEqual(before);
});

it('refuses an untrusted index with its code', async () => {
  const { root } = captured();
  chmodSync(join(root, NAMES.dataDir, NAMES.archiveDir, 'index-0.db'), 0o644);
  expect(await runRecallCommand(['search', 'migration'], { cwd: root })).toEqual(refusal('UNTRUSTED_FILE'));
});

it.each([
  ['no subcommand', [], 'BAD_INPUT'],
  ['an unknown subcommand', ['delete', 'x'], 'BAD_INPUT'],
  ['a search with no query', ['search'], 'BAD_INPUT'],
  ['an unknown option', ['search', '--path', '/etc', 'x'], 'BAD_INPUT'],
  ['an option with no value', ['search', 'x', '--limit'], 'BAD_INPUT'],
  ['a repeated option', ['search', '--limit', '1', '--limit', '2', 'x'], 'BAD_INPUT'],
  ['a limit that is no number', ['search', '--limit', 'many', 'x'], 'BAD_INPUT'],
  ['a limit over 8', ['search', '--limit', '9', 'x'], 'LIMIT_TOO_LARGE'],
  ['a query over 512 characters', ['search', 'q'.repeat(513)], 'INPUT_TOO_LARGE'],
  ['a query of 17 terms', ['search', ...Array.from({ length: 17 }, (_, i) => `t${i}`)], 'INPUT_TOO_LARGE'],
  ['a show with no citation', ['show'], 'BAD_INPUT'],
  ['a show with two citations', ['show', `${SESSION}#1`, `${SESSION}#2`], 'BAD_INPUT'],
  ['a show with a search option', ['show', `${SESSION}#1`, '--limit', '2'], 'BAD_INPUT'],
  ['a context over 20', ['show', `${SESSION}#1`, '--context', '21'], 'LIMIT_TOO_LARGE'],
  ['a citation of no known form', ['show', 'nonsense'], 'BAD_INPUT'],
] as const)('refuses %s with its code and a fixed message that does not repeat the input', async (_name, args, code) => {
  const { root } = captured();
  const result = await runRecallCommand(args, { cwd: root });
  expect(result).toEqual(refusal(code));
});

it('takes a query that starts with a dash after a double dash', async () => {
  const { root, p } = captured();
  captureIndexed(p, OTHER_SESSION, ['the flag -verbose is set']);
  const result = await runRecallCommand(['search', '--', '-verbose'], { cwd: root });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.join('\n')).toContain('the flag -verbose is set');
});

it('says that sessions of an agent of the released table wait to be read', () => {
  const { root, p } = captured();
  unwrap(coverAllAgents(p, { table: activeTable() }));
  unwrap(writeCache(p, { sessions: new Map(), folders: [], stamp: null, unread: 2, listed: new Set() }));
  unwrap(raiseWake(p));

  const run = cli(root, 'recall', 'search', 'rollback');

  expect(run).toMatchObject({ kind: 'clean', stdout: `${unwrap(search(p, { query: 'rollback' }))}\n2 sessions wait to be read.\n`, stderr: '' });
});
