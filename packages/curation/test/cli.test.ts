import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ERROR_CODES, ERROR_MESSAGES, NAMES } from '@internal/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { CURATION_ERROR_CODES } from '../src/core/errors.js';
import { CURATION_SUBCOMMANDS, runCommand } from '../src/shell/cli.js';
import type { CliResult } from '../src/shell/cli.js';
import type { Store } from '../src/shell/db.js';
import { archive } from '../src/shell/ports.js';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { stoppedClock } from './fixtures/busy.js';
import { closeAll, commitItems, itemId, openFixtureStore, put } from './fixtures/curation-store.js';
import type { StoreEnv } from './fixtures/curation-store.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';

useHomeTrap();

const opened: Store[] = [];
afterEach(() => closeAll(opened));

const OPTIONS = { archive, now: () => 1_700_000_000_000, busyMs: 500, clock: stoppedClock } as const;
const run = (cwd: string, ...argv: string[]): Promise<CliResult> => runCommand(argv, { cwd }, { command: OPTIONS });

/** A project with a store and three items: one active, one candidate and one retired. */
function withItems(): StoreEnv {
  const env = openFixtureStore(createTestProject(), opened);
  commitItems(env, [
    put('alpha', 'lesson', 'Keep alpha in view.'),
    put('beta', 'pitfall', 'Avoid beta.', { state: 'candidate' }),
    put('gamma', 'decision', 'Gamma was chosen.', { state: 'retired' }),
  ]);
  return env;
}

const text = (lines: readonly string[]): string => lines.join('\n');
const codeLine = (code: (typeof ERROR_CODES)[number]): string => `${code}: ${ERROR_MESSAGES[code]}`;

describe('the curation subcommands: parser and routes', () => {
  it('names the ten commands of the plan', () => {
    expect([...CURATION_SUBCOMMANDS].sort()).toEqual([
      'accept', 'doctor', 'pin', 'promote', 'purge', 'restore', 'retire', 'show', 'status', 'unpin',
    ]);
  });

  // TP-115
  it('routes status to the store and exits zero', async () => {
    const env = withItems();

    const result = await run(env.root, 'status');

    expect(result).toMatchObject({ exitCode: 0, stderr: [] });
    expect(text(result.stdout)).toContain('curation: enabled');
  });

  // TP-115
  it('reports an absent store as not installed and exits zero', async () => {
    const project = createTestProject();

    expect(await run(project.root, 'status')).toEqual({ exitCode: 0, stdout: ['curation: not installed'], stderr: [] });
  });

  // TP-115
  it('routes show to the item with its fields, and routes purge to the removal of the item', async () => {
    const env = withItems();

    const shown = await run(env.root, 'show', itemId('alpha'));
    expect(shown).toMatchObject({ exitCode: 0, stderr: [] });
    expect(text(shown.stdout)).toContain('Keep alpha in view.');
    expect((await run(env.root, 'purge', itemId('alpha'))).exitCode).toBe(0);
    expect(await run(env.root, 'show', itemId('alpha'))).toEqual({ exitCode: 1, stdout: [], stderr: [codeLine('NOT_FOUND')] });
  });

  it('routes pin, unpin, retire, accept and restore to one item each', async () => {
    const env = withItems();

    expect(text((await run(env.root, 'pin', itemId('alpha'))).stdout)).toContain('pin');
    expect(text((await run(env.root, 'unpin', itemId('alpha'))).stdout)).toContain('unpin');
    expect(text((await run(env.root, 'accept', itemId('beta'))).stdout)).toContain('accept');
    expect(text((await run(env.root, 'retire', itemId('beta'))).stdout)).toContain('retire');
    expect(text((await run(env.root, 'restore', itemId('gamma'))).stdout)).toContain('restore');
  });

  it('prints the report of doctor as fixed fields, with no path and no message text', async () => {
    const env = withItems();

    const result = await run(env.root, 'doctor');

    expect(result).toMatchObject({ exitCode: 0, stderr: [] });
    const [line] = result.stdout;
    expect(line?.startsWith(`${NAMES.curationDir}: {`)).toBe(true);
    const report = JSON.parse((line ?? '').slice(NAMES.curationDir.length + 2)) as Record<string, unknown>;
    expect(report).toMatchObject({ anchor: 'present', store: { state: 'open' } });
    expect(text(result.stdout)).not.toContain(env.root);
  });

  it('refuses a missing, an unknown and a misspelled subcommand with BAD_INPUT and runs nothing', async () => {
    const env = withItems();

    for (const argv of [[], ['help'], ['Status'], ['status '], ['--help'], ['init']]) {
      expect(await run(env.root, ...argv), argv.join(' ')).toEqual({ exitCode: 1, stdout: [], stderr: [codeLine('BAD_INPUT')] });
    }
  });

  it('refuses a missing, an extra or a malformed argument and never echoes it', async () => {
    const env = withItems();
    const secret = 'zq-argument-marker-91c4';

    const cases = [
      ['status', 'extra'], ['doctor', 'extra'], ['show'], ['pin'], ['pin', itemId('alpha'), itemId('beta')],
      ['show', secret], ['promote'], ['purge', `${secret}/../x`], ['retire', ''],
    ];
    for (const argv of cases) {
      const result = await run(env.root, ...argv);
      expect(result.exitCode, argv.join(' ')).toBe(1);
      expect(result.stdout, argv.join(' ')).toEqual([]);
      expect(text(result.stderr), argv.join(' ')).toMatch(/^[A-Z_]+: [^\n]+$/u);
      expect(text(result.stderr)).not.toContain(secret);
    }
  });
});

describe('the code boundary of the curation subcommands', () => {
  // TP-160
  it('prints only contract codes, maps a curation code to its contract code and keeps the curation code in the log', async () => {
    const env = withItems();

    // A retired item cannot be pinned: CURATION_TRANSITION, which the contract knows as BAD_INPUT.
    const refused = await run(env.root, 'pin', itemId('gamma'));

    expect(refused).toEqual({ exitCode: 1, stdout: [], stderr: [codeLine('BAD_INPUT')] });
    expect(text(refused.stderr)).not.toMatch(/CURATION_/u);
    expect(readFileSync(join(env.curationDir, NAMES.errorLog), 'utf8')).toContain('CURATION_TRANSITION');
  });

  it('prints a contract code that a command returns as it is, and writes no log line for it', async () => {
    const env = withItems();

    const result = await run(env.root, 'show', itemId('missing'));

    expect(result).toEqual({ exitCode: 1, stdout: [], stderr: [codeLine('NOT_FOUND')] });
    expect(existsSync(join(env.curationDir, NAMES.errorLog))).toBe(false);
  });

  it('holds no curation code among the contract codes, so that the map is the only way across', () => {
    for (const code of CURATION_ERROR_CODES) expect(ERROR_CODES).not.toContain(code);
  });

  // TP-115
  it('prints the code of the failed project check and runs no command in a folder with no active project', async () => {
    const root = emptyRoot(false);

    for (const sub of ['status', 'doctor']) {
      const result = await run(root, sub);
      expect(result.exitCode, sub).toBe(1);
      expect(result.stdout, sub).toEqual([]);
      expect(text(result.stderr), sub).toMatch(/^[A-Z_]+: [^\n]+$/u);
    }
  });
});
