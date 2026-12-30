import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { INSTALL_RECORD_NAME } from '../../curation/src/core/install.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord } from '../../curation/src/core/runner-record.js';
import { runLifecycleCommand } from '../src/commands/run.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
const claude = useFakeClaude();

const ONLY_CLAUDE = 'BAD_INPUT: This version can use only these programs for the lessons: claude-code.';
const MISSING = 'NOT_FOUND: The program of this curator is not on the search path.';

const made: string[] = [];
let home: string;
let root: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(homedir(), 'curator-home-')));
  root = emptyRoot(true);
  made.push(home, root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

const init = (args: readonly string[], cwd = root, env: NodeJS.ProcessEnv = {}) => runLifecycleCommand('init', args, {
  cwd, node: process.execPath, entry: bin,
  env: { HOME: home, PATH: [realpathSync(claude().dir), '/usr/bin', '/bin'].join(delimiter), ...env },
});
const record = (name: string): string => join(root, NAMES.gitDir, name);
const savedModel = (): unknown => {
  const db = new DatabaseSync(join(root, NAMES.gitDir, NAMES.gitStoreDir, NAMES.curationDir, 'curation.db'), { readOnly: true });
  try {
    return db.prepare(`SELECT value FROM config WHERE key = 'curator_model'`).get()?.['value'];
  } finally {
    db.close();
  }
};
/** A project whose lessons Codex writes, as a later version leaves it. */
async function fixedCodex(): Promise<void> {
  await init([]);
  const program = join(home, 'codex');
  copyFileSync(join(claude().dir, 'claude'), program);
  chmodSync(program, 0o755);
  rmSync(record(INSTALL_RECORD_NAME));
  writeFileSync(record(RUNNER_RECORD_NAME),
    encodeRunnerRecord({ kind: 'fixed', agent: 'codex', path: program, dev: '1', ino: '2' }), { mode: 0o600 });
}
const unchanged = async (run: () => Promise<unknown>): Promise<unknown> => {
  const before = [snapshot(root), snapshot(home)];
  const result = await run();
  expect([snapshot(root), snapshot(home)]).toEqual(before);
  return result;
};

describe('the arguments of init', () => {
  it.each<readonly [readonly string[]]>([
    [['--curator']],
    [['--curator', 'claude-code', '--curator', 'claude-code']],
    [['--curator-model', 'a', '--curator-model', 'a']],
    [['--curator', '--curator-model']],
    [['--curator', 'gemini-cli']],
    [['--curator', 'claude-code', '--stand-alone']],
    [['--stand-alone', '--curator-model', 'claude-sonnet-4-6']],
    [['--curator', 'claude-code', 'more']],
    [['claude-code']],
  ])('refuses %j before any work', async args => {
    expect(await unchanged(() => init(args))).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^BAD_INPUT: /u)] });
  });

  it.each(['codex', 'pi'])('refuses %s, which has no row in this version, with a fixed text and no write', async name => {
    expect(await unchanged(() => init(['--curator', name]))).toEqual({ exitCode: 1, stdout: [], stderr: [ONLY_CLAUDE] });
    expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
  });

  it('refuses a project with no Git', async () => {
    const plain = emptyRoot(false);
    made.push(plain);

    expect(await init(['--curator', 'claude-code'], plain)).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^NO_ANCHOR: /u)] });

    expect(existsSync(join(plain, NAMES.dataDir))).toBe(false);
  });

  it('refuses a program that is not on the search path, with no write', async () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');

    expect(await unchanged(() => init(['--curator', 'claude-code']))).toEqual({ exitCode: 1, stdout: [], stderr: [MISSING] });
  });

  it('keeps the present runner when the program is not there', async () => {
    await fixedCodex();
    vi.stubEnv('PATH', '/usr/bin:/bin');

    expect(await unchanged(() => init(['--curator', 'claude-code']))).toEqual({ exitCode: 1, stdout: [], stderr: [MISSING] });
  });
});

describe('init with a set program that is gone', () => {
  const gone = (name: string): string =>
    `${name} is not on the search path. The lessons wait. Correct your PATH, then run archive init again.`;
  const waits = (stdout: readonly string[]) => stdout.filter(line => line.includes('not on the search path'));

  it('keeps the record and says so, also when it is already initialized', async () => {
    await init([]);
    const before = readFileSync(record(INSTALL_RECORD_NAME), 'utf8');
    vi.stubEnv('PATH', '/usr/bin:/bin');
    const program = join(claude().dir, 'claude');
    renameSync(program, `${program}-gone`);

    // The other tests of this file use the same program.
    const second = await init([]).finally(() => renameSync(`${program}-gone`, program));

    expect(second).toMatchObject({ exitCode: 0, stderr: [] });
    expect(second.stdout[0]).toBe('already initialized');
    expect(waits(second.stdout)).toEqual([gone('Claude Code')]);
    expect(readFileSync(record(INSTALL_RECORD_NAME), 'utf8')).toBe(before);
  });

  it('gives no such line while the program is there', async () => {
    await init([]);

    expect(waits((await init([])).stdout)).toEqual([]);
  });

  it('gives no such line while the recorded program can still start', async () => {
    await init([]);
    vi.stubEnv('PATH', '/usr/bin:/bin');

    expect(waits((await init([])).stdout)).toEqual([]);
  });

  it('gives no such line for a project with no curation', async () => {
    const plain = emptyRoot(false);
    made.push(plain);
    vi.stubEnv('PATH', '/usr/bin:/bin');

    const run = await init([], plain);

    expect([run.exitCode, waits(run.stdout)]).toEqual([0, []]);
  });
});

describe('init with no program of an agent on this machine', () => {
  const lessons = 'Lessons will use Claude Code (Anthropic) when it is signed in.';
  const run = (...command: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin, ...command], {
    cwd: root, env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8', input: '',
  });

  it('succeeds and says so, status says that the lessons wait, and doctor finds nothing to fix', () => {
    const set = run('init');
    expect([set.status, set.stdout.includes(lessons)]).toEqual([0, true]);

    expect(run('curation', 'status').stdout).toContain('curator: none yet. Lessons wait for Claude Code (Anthropic) to be signed in.');

    const report = run('doctor');
    expect(report.status).toBe(0);
    expect(report.stdout.includes('"state": "open"')).toBe(true);
    // The archive block shows the setup of curation once the setup of the archive is good.
    expect(/archive: \{\n\s+"setup": "ok"/u.test(report.stdout)).toBe(true);
    expect(report.stdout.trimEnd().endsWith(lessons)).toBe(true);
  });
});

describe('init with a curator', () => {
  const named = 'Claude Code (Anthropic) writes the lessons. It gets excerpts of the sessions of this project.';

  it('sets it, names its company, and changes nothing the second time', async () => {
    expect(await init(['--curator', 'claude-code'])).toEqual({ exitCode: 0, stdout: ['initialized', named], stderr: [] });
    expect(existsSync(record(INSTALL_RECORD_NAME))).toBe(true);

    expect(await init(['--curator', 'claude-code'])).toEqual({ exitCode: 0, stdout: ['already initialized', named], stderr: [] });
  });

  it('changes a fixed program', async () => {
    await fixedCodex();

    expect(await init(['--curator', 'claude-code'])).toEqual({ exitCode: 0, stdout: ['initialized', named], stderr: [] });

    expect([existsSync(record(INSTALL_RECORD_NAME)), existsSync(record(RUNNER_RECORD_NAME))]).toEqual([true, false]);
  });

  it('replaces a damaged second record', async () => {
    await init([]);
    rmSync(record(INSTALL_RECORD_NAME));
    writeFileSync(record(RUNNER_RECORD_NAME), '{', { mode: 0o600 });
    expect(await init([])).toMatchObject({ exitCode: 1 });

    expect(await init(['--curator', 'claude-code'])).toMatchObject({ exitCode: 0 });

    expect([existsSync(record(INSTALL_RECORD_NAME)), existsSync(record(RUNNER_RECORD_NAME))]).toEqual([true, false]);
  });

  it.each<readonly [readonly string[]]>([
    [['--curator', 'claude-code', '--curator-model', 'claude-sonnet-4-6']],
    [['--curator-model', 'claude-sonnet-4-6', '--curator', 'claude-code']],
  ])('saves the model for the new program: %j', async args => {
    await fixedCodex();

    expect(await init(args)).toMatchObject({ exitCode: 0 });

    expect(savedModel()).toBe('claude-sonnet-4-6');
  });

  it('takes claude-code in a managed project', async () => {
    const env = { [NAMES.consentFileEnv]: join(root, 'consent.json') };

    expect(await init(['--curator', 'claude-code'], root, env)).toEqual(
      { exitCode: 0, stdout: ['initialized', named], stderr: [] });
  });

  it('makes no folder for a refused name in a managed project', async () => {
    mkdirSync(join(home, 'keep'));
    const env = { [NAMES.consentFileEnv]: join(root, 'consent.json') };

    expect(await unchanged(() => init(['--curator', 'codex'], root, env))).toMatchObject({ exitCode: 1, stderr: [ONLY_CLAUDE] });
    expect(readFileSync(join(root, NAMES.gitDir, 'HEAD'), 'utf8')).toContain('ref:');
  });
});
