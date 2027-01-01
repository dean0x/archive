import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ERROR_CODES, ERROR_MESSAGES, NAMES } from '@internal/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { CURATION_ERROR_CODES } from '../src/core/errors.js';
import { planPromotion } from '../src/core/promote.js';
import type { Sha256 } from '../src/core/promote.js';
import { CURATION_SUBCOMMANDS, runCommand } from '../src/shell/cli.js';
import type { CliResult } from '../src/shell/cli.js';
import type { Store } from '../src/shell/db.js';
import { archive } from '../src/shell/ports.js';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { stoppedClock } from './fixtures/busy.js';
import { closeAll, commitItems, good, itemId, openFixtureStore, put, rawDb, ruleItem } from './fixtures/curation-store.js';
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
  it('names the curation commands', () => {
    expect([...CURATION_SUBCOMMANDS].sort()).toEqual([
      'accept', 'doctor', 'list', 'pin', 'promote', 'purge', 'restore', 'retire', 'show', 'status', 'unpin',
    ]);
  });

  // TP-115
  it('routes status to the store and exits zero', async () => {
    const env = withItems();

    const result = await run(env.root, 'status');

    expect(result).toMatchObject({ exitCode: 0, stderr: [] });
    expect(text(result.stdout)).toContain('curation: enabled');
  });

  it('shows the latest curator failure in status without any log text', async () => {
    const env = withItems();
    const log = join(env.curationDir, NAMES.curatorCallLog);
    const call = { at: '2026-12-01T00:00:00.000Z', inputTokens: null, outputTokens: null, code: 'CURATION_SIGNED_OUT' };
    writeFileSync(log, `${JSON.stringify(call)}\nunknown text\n`, { mode: 0o600 });
    const result = await run(env.root, 'status');
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain('The last curator call failed: CURATION_SIGNED_OUT. Run archive doctor.');
    expect(text(result.stdout)).not.toContain('unknown text');
  });

  it('says in status how many notes the last good call left out, in fixed words', async () => {
    const env = withItems();
    const call = { at: '2026-12-01T00:00:00.000Z', inputTokens: 1, outputTokens: 1, code: 'ok', leftOut: 1, reasons: [{ check: 'text-secret' }] };
    writeFileSync(join(env.curationDir, NAMES.curatorCallLog), `${JSON.stringify(call)}\n`, { mode: 0o600 });
    const result = await run(env.root, 'status');
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain('The last curator call left out 1 note: the text holds a possible secret.');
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

const sha256: Sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const FOREIGN_SKILL = 'A skill that a user wrote by hand.\n';

/**
 * Stop the promotion of `alpha` after its first step: the folder of the skill exists, it holds a `SKILL.md` that this
 * module did not write, and the promotion is recorded. The file of the skill is the result.
 */
function strandWithForeignSkill(env: StoreEnv): string {
  const fields = ruleItem('alpha', 'lesson', 'Keep alpha in view.').fields;
  const plan = good(planPromotion({ state: 'active', fields }, archive.scanSecrets, sha256));
  const folder = join(env.root, NAMES.claudeDir, NAMES.skillsDir, plan.slug);
  mkdirSync(folder, { recursive: true, mode: 0o755 });
  const file = join(folder, 'SKILL.md');
  writeFileSync(file, FOREIGN_SKILL, { mode: 0o644 });
  const { dev, ino } = statSync(folder, { bigint: true });
  rawDb(env, db => {
    const revision = Number(db.prepare('SELECT revision FROM items WHERE id = ?').get(itemId('alpha'))?.['revision']);
    db.prepare(`INSERT INTO promotion_intents (item_id, slug, folder_dev, folder_ino, item_revision, generation, content_sha,
      created_ms) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(itemId('alpha'), plan.slug, dev.toString(), ino.toString(), revision, plan.sha256, 1_700_000_000_000);
  });
  return file;
}

describe('the exit code of promote', () => {
  it('exits one with the report on stdout and nothing on stderr when the promotion ends in a conflict, and changes nothing', async () => {
    const env = withItems();
    const file = strandWithForeignSkill(env);

    const result = await run(env.root, 'promote', itemId('alpha'));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toEqual([]);
    expect(text(result.stdout)).toContain(`promotion of ${itemId('alpha')} cannot finish (foreign)`);
    expect(text(result.stdout)).toContain('Nothing was changed.');
    expect(readFileSync(file, 'utf8')).toBe(FOREIGN_SKILL);
    expect(rawDb(env, db => db.prepare('SELECT state FROM items WHERE id = ?').get(itemId('alpha'))?.['state'])).toBe('active');
  });

  it('exits zero and prints the skill when the promotion finishes', async () => {
    const env = withItems();

    const result = await run(env.root, 'promote', itemId('alpha'));

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(text(result.stdout)).toContain(`promoted ${itemId('alpha')} as ${NAMES.claudeDir}/${NAMES.skillsDir}/`);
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

  it.each(['show', 'purge', 'pin', 'unpin', 'retire', 'accept', 'restore', 'promote'])(
    'refuses an item id of a wrong form for %s with BAD_INPUT, and writes no log line for it', async command => {
      const env = withItems();

      const result = await run(env.root, command, 'Not An Id');

      expect(result).toEqual({ exitCode: 1, stdout: [], stderr: [codeLine('BAD_INPUT')] });
      expect(existsSync(join(env.curationDir, NAMES.errorLog))).toBe(false);
    },
  );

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
