import {
  appendFileSync, chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err, ok } from '@internal/contract';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CurationErrorCode, CurationResult, ShellResult } from '../src/core/errors.js';
import {
  DEVFLOW_CONFIG_FILE, DEVFLOW_DIR, MAX_CONFIG_BYTES, planDisable, planRestore,
} from '../src/core/devflow-config.js';
import type { DisablePlan, RestorePlan } from '../src/core/devflow-config.js';
import { closeStore, createStore } from '../src/shell/db.js';
import { MANUAL_DISABLE, MAX_UNDO_ROWS, disableDevflow, restoreDevflow } from '../src/shell/devflow-switch.js';
import type { Refusal, SwitchEnv } from '../src/shell/devflow-switch.js';
import { GIT_TIMEOUT_MS, git } from '../src/shell/git.js';
import type { GitPort } from '../src/shell/git.js';
import { createLifecycle } from '../src/shell/lifecycle.js';
import { archive } from '../src/shell/ports.js';
import type { StagePort } from '../src/shell/ports.js';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { runGit } from '../../../tests/helpers/git.js';
import { stoppedClock } from './fixtures/busy.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';
import { hookFs, systemError } from './fixtures/fs-spy.js';
import { createRig, startEnv } from './fixtures/worker-rig.js';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function value<T>(result: CurationResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function codeOf<T>(result: CurationResult<T>): CurationErrorCode | 'ok' {
  return result.ok ? 'ok' : result.error.code;
}

function disabledText(text: string): string {
  const plan: DisablePlan = value(planDisable(encode(text)));
  if (plan.kind !== 'write') throw new Error(`plan is ${plan.kind}`);
  return decode(plan.bytes);
}

function restoredText(text: string, created = false): string {
  const plan: RestorePlan = value(planRestore(encode(text), created));
  if (plan.kind !== 'write') throw new Error(`plan is ${plan.kind}`);
  return decode(plan.bytes);
}

/** A valid config of exactly `size` bytes that holds the given `features` text. */
function configOfSize(size: number, features: string): string {
  const head = `{"features":${features},"pad":"`;
  const tail = '"}';
  return head + 'x'.repeat(size - head.length - tail.length) + tail;
}

describe('core', () => {
  test('the devflow names are the folder and file of devflow', () => {
    expect(`${DEVFLOW_DIR}/${DEVFLOW_CONFIG_FILE}`).toBe('.devflow/config.json');
  });

  // TP-139 (pure plan rules)
  describe('TP-139 the switch plans only features.curation false and keeps every other key', () => {
    test('a missing file is planned as a new file that holds that key alone', () => {
      const plan = value(planDisable(null));
      expect(plan.kind).toBe('write');
      if (plan.kind !== 'write') return;
      expect(plan.created).toBe(true);
      expect(JSON.parse(decode(plan.bytes))).toEqual({ features: { curation: false } });
    });

    test('a config without features gains one features object at the end and keeps the layout', () => {
      const original = '{\n  "reviewPublication": "auto",\n  "zeta": [1, 2]\n}\n';
      const next = disabledText(original);
      expect(next).toBe('{\n  "reviewPublication": "auto",\n  "zeta": [1, 2],\n  "features": {"curation": false}\n}\n');
      expect(Object.keys(JSON.parse(next) as object)).toEqual(['reviewPublication', 'zeta', 'features']);
    });

    test('an existing features object gains only the curation key after its other keys', () => {
      const original = '{"a": 1, "features": {"memory": true, "knowledge": false}, "b": {"c": null}}';
      const next = disabledText(original);
      expect(next).toBe('{"a": 1, "features": {"memory": true, "knowledge": false, "curation": false}, "b": {"c": null}}');
    });

    test('an empty object and an empty features object take the key', () => {
      expect(JSON.parse(disabledText('{}'))).toEqual({ features: { curation: false } });
      expect(JSON.parse(disabledText(' { "features" : { } } '))).toEqual({ features: { curation: false } });
    });

    test('key order, integer-like keys, large numbers and escapes stay byte for byte', () => {
      const original = '{"b": 1, "2": 12345678901234567890, "1": 1e999, "a\\u0062": "\\ud83d\\ude00", "x": 0.10}';
      const next = disabledText(original);
      expect(next.startsWith(original.slice(0, -1))).toBe(true);
      expect(next).toBe(`${original.slice(0, -1)}, "features": {"curation": false}}`);
    });

    test('the plan does not change its input and returns new bytes', () => {
      const input = encode('{"a": 1}');
      const copy = Uint8Array.from(input);
      const plan = value(planDisable(input));
      expect(input).toEqual(copy);
      if (plan.kind === 'write') expect(plan.bytes).not.toBe(input);
    });

    test('the written file stays parseable and plans no further change', () => {
      const next = disabledText('{"a": 1}');
      expect(value(planDisable(encode(next)))).toEqual({ kind: 'none' });
    });

    test('a plan that would grow the file past the size cap is refused', () => {
      const fits = configOfSize(MAX_CONFIG_BYTES - 1, '{}');
      expect(codeOf(planDisable(encode(fits)))).toBe('CURATION_LIMIT');
    });
  });

  // TP-140 (pure rule: the explicit key)
  describe('TP-140 an explicit features.curation key means no change', () => {
    test.each(['true', 'false', 'null', '"off"', '0', '{}'])('the value %s is left as it is', raw => {
      const original = `{"features": {"curation": ${raw}}}`;
      expect(value(planDisable(encode(original)))).toEqual({ kind: 'none' });
    });

    test('a key of another feature or a nested key of that name is no explicit key', () => {
      expect(value(planDisable(encode('{"features": {"memory": false}}'))).kind).toBe('write');
      expect(value(planDisable(encode('{"curation": false, "other": {"features": {"curation": true}}}'))).kind).toBe('write');
    });
  });

  // TP-141 (pure guards)
  describe('TP-141 a config that fails a guard is refused with no plan', () => {
    const refused: ReadonlyArray<readonly [string, Uint8Array, CurationErrorCode]> = [
      ['a file of 4,096 bytes', encode(configOfSize(MAX_CONFIG_BYTES, '{"curation": true}')), 'CURATION_LIMIT'],
      ['a large file', encode(configOfSize(MAX_CONFIG_BYTES * 4, '{"curation": true}')), 'CURATION_LIMIT'],
      ['a UTF-8 byte order mark', new Uint8Array([0xef, 0xbb, 0xbf, ...encode('{}')]), 'CURATION_SCHEMA'],
      ['a UTF-16 byte order mark', new Uint8Array([0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00]), 'CURATION_SCHEMA'],
      ['bytes that are not UTF-8', new Uint8Array([0x7b, 0xc3, 0x28, 0x7d]), 'CURATION_SCHEMA'],
      ['a repeated top-level key', encode('{"a": 1, "a": 2}'), 'CURATION_SCHEMA'],
      ['a repeated key written with an escape', encode('{"ab": 1, "a\\u0062": 2}'), 'CURATION_SCHEMA'],
      ['a repeated key in a nested object', encode('{"x": {"y": 1, "y": 1}}'), 'CURATION_SCHEMA'],
      ['a repeated key in an object inside an array', encode('{"x": [{"y": 1, "y": 1}]}'), 'CURATION_SCHEMA'],
      ['a repeated features key', encode('{"features": {}, "features": {}}'), 'CURATION_SCHEMA'],
      ['a repeated curation key', encode('{"features": {"curation": true, "curation": false}}'), 'CURATION_SCHEMA'],
      ['a parse error', encode('{"a": 1,}'), 'CURATION_SCHEMA'],
      ['text after the object', encode('{"a": 1} x'), 'CURATION_SCHEMA'],
      ['an empty file', encode(''), 'CURATION_SCHEMA'],
      ['a cut-off file', encode('{"features": {"curation"'), 'CURATION_SCHEMA'],
      ['an array at the top', encode('[{"features": {}}]'), 'CURATION_SCHEMA'],
      ['a string at the top', encode('"features"'), 'CURATION_SCHEMA'],
      ['a null at the top', encode('null'), 'CURATION_SCHEMA'],
      ['a number at the top', encode('7'), 'CURATION_SCHEMA'],
      ['nesting deeper than the cap', encode(`{"a": ${'['.repeat(40)}${']'.repeat(40)}}`), 'CURATION_SCHEMA'],
    ];

    test.each(refused)('%s', (_name, bytes, code) => {
      expect(codeOf(planDisable(bytes))).toBe(code);
    });

    test('the size cap is exclusive: 4,095 bytes pass and 4,096 bytes do not', () => {
      expect(codeOf(planDisable(encode(configOfSize(MAX_CONFIG_BYTES - 1, '{"curation": true}'))))).toBe('ok');
      expect(codeOf(planDisable(encode(configOfSize(MAX_CONFIG_BYTES, '{"curation": true}'))))).toBe('CURATION_LIMIT');
    });

    test.each(['"on"', 'null', '[]', 'true', '7'])('a features value %s is refused, as the key cannot be added', raw => {
      expect(codeOf(planDisable(encode(`{"features": ${raw}, "a": 1}`)))).toBe('CURATION_SCHEMA');
    });

    test('the same guards refuse a restore', () => {
      for (const [, bytes] of refused) expect(planRestore(bytes, false).ok).toBe(false);
    });

    test('a short run of broken text never throws', () => {
      const broken = ['{', '}', '{"a"', '{"a":', '{"a":}', '"\\', '{"a":"\\', '{"a":tru}', '\u0000', '{"a":1 "b":2}', '{,}'];
      for (const text of broken) {
        expect(planDisable(encode(text)).ok).toBe(false);
        expect(planRestore(encode(text), true).ok).toBe(false);
      }
    });
  });

  // TP-145 (pure plan rules)
  describe('TP-145 the restore removes only an unchanged key or a file created solely for it', () => {
    test('a key that still equals false is removed and the other bytes stay', () => {
      const original = '{\n  "reviewPublication": "auto",\n  "features": {\n    "memory": true\n  }\n}\n';
      expect(restoredText(disabledText(original))).toBe(original);
    });

    test('the restore of a switch undoes the added key at every position', () => {
      const first = '{"features": {"curation": false, "memory": true}, "a": 1}';
      expect(restoredText(first)).toBe('{"features": {"memory": true}, "a": 1}');
      const middle = '{"features": {"memory": true, "curation": false, "knowledge": true}}';
      expect(restoredText(middle)).toBe('{"features": {"memory": true, "knowledge": true}}');
      const last = '{"features": {"memory": true, "curation": false}}';
      expect(restoredText(last)).toBe('{"features": {"memory": true}}');
    });

    test.each(['true', 'null', '"false"', '0', '[false]', '{}', ' true '])('a key that the user changed to %s stays', raw => {
      const text = `{"features": {"curation": ${raw}}, "a": 1}`;
      expect(value(planRestore(encode(text), false))).toEqual({ kind: 'none' });
      expect(value(planRestore(encode(text), true))).toEqual({ kind: 'none' });
    });

    test('a key that the user removed, or a features value that is gone, leaves nothing to do', () => {
      expect(value(planRestore(encode('{"features": {"memory": true}}'), false))).toEqual({ kind: 'none' });
      expect(value(planRestore(encode('{"a": 1}'), true))).toEqual({ kind: 'none' });
      expect(value(planRestore(encode('{"features": "x"}'), true))).toEqual({ kind: 'none' });
    });

    test('a missing file leaves nothing to do', () => {
      expect(value(planRestore(null, true))).toEqual({ kind: 'none' });
    });

    test('a created file that holds the key alone is removed', () => {
      const created = value(planDisable(null));
      if (created.kind !== 'write') throw new Error('no file');
      expect(value(planRestore(created.bytes, true))).toEqual({ kind: 'remove' });
    });

    test('a created file that holds a user key as well is rewritten, not removed', () => {
      const text = '{"features": {"curation": false}, "mine": 1}';
      expect(value(planRestore(encode(text), true)).kind).toBe('write');
      expect(restoredText(text, true)).toBe('{"features": {}, "mine": 1}');
      const other = '{"features": {"curation": false, "memory": true}}';
      expect(restoredText(other, true)).toBe('{"features": {"memory": true}}');
    });

    test('a file that this module did not create is never removed', () => {
      const alone = '{"features": {"curation": false}}';
      expect(value(planRestore(encode(alone), false)).kind).toBe('write');
      expect(restoredText(alone, false)).toBe('{"features": {}}');
    });

    test('a file that fails a guard is refused so that the undo record stays', () => {
      expect(codeOf(planRestore(encode('{"features": {"curation": false},}'), true))).toBe('CURATION_SCHEMA');
      expect(codeOf(planRestore(encode(configOfSize(MAX_CONFIG_BYTES, '{"curation": false}')), true))).toBe('CURATION_LIMIT');
    });

    test('the restore does not change its input', () => {
      const input = encode('{"features": {"curation": false}, "a": 1}');
      const copy = Uint8Array.from(input);
      planRestore(input, false);
      expect(input).toEqual(copy);
    });
  });
});

const T0 = 1_700_000_000_000;
const limit = { remainingMs: () => 2_000 };
const BASE = '{\n  "reviewPublication": "auto"\n}\n';
const DISABLED = '{\n  "reviewPublication": "auto",\n  "features": {"curation": false}\n}\n';
const RESTORED = '{\n  "reviewPublication": "auto",\n  "features": {}\n}\n';
const noStages: StagePort = { cleanup: () => ok(undefined), readText: () => ok([]) };

type Env = TestProject & { readonly dbPath: string };

function good<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function codeOfShell<T>(result: ShellResult<T>): string {
  return result.ok ? 'ok' : result.error.code;
}

function setup(): Env {
  const project = createTestProject();
  closeStore(good(createStore(project.project, { deadline: limit })));
  return { ...project, dbPath: join(project.curationDir, 'curation.db') };
}

function envOf(over: Partial<SwitchEnv> = {}): SwitchEnv {
  return {
    archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock, nameSuffix: () => 'testsuffix', ...over,
  };
}

function rawRows(env: Env, sql: string): readonly Record<string, unknown>[] {
  const db = new DatabaseSync(env.dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all().map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

const undoRows = (env: Env): readonly Record<string, unknown>[] => rawRows(env, 'SELECT * FROM devflow_undo ORDER BY root');

function raw(env: Env, run: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(env.dbPath);
  try {
    run(db);
  } finally {
    db.close();
  }
}

const configOf = (root: string): string => join(root, DEVFLOW_DIR, DEVFLOW_CONFIG_FILE);

/** Make `.devflow/` and, unless `text` is null, its config file. Returns the config path. */
function seedDevflow(root: string, text: string | null, mode = 0o644): string {
  const dir = join(root, DEVFLOW_DIR);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  const path = configOf(root);
  if (text !== null) {
    writeFileSync(path, text);
    chmodSync(path, mode);
  }
  return path;
}

/** The name and text of each entry of a folder, so that a test can prove that nothing changed. */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir).sort().map(name => {
    const path = join(dir, name);
    return [name, lstatSync(path).isDirectory() ? '<folder>' : readFileSync(path, 'utf8')];
  }));
}

/** Disable the checkout of the project, with a config of `text`. Returns the config path. */
function disabledConfig(env: Env, text: string | null = BASE): string {
  const path = seedDevflow(env.root, text);
  expect(good(disableDevflow(env.project, env.root, envOf())).kind).toBe('disabled');
  return path;
}

/** Replace a file with a new file of the same bytes and mode, so that only its identity changes. */
function replaceWithCopy(path: string): void {
  const text = readFileSync(path, 'utf8');
  const next = `${path}.copy`;
  writeFileSync(next, text);
  chmodSync(next, 0o644);
  renameSync(next, path);
}

/** A linked worktree of the project with its own `.devflow/config.json`. */
function addWorktree(env: Env): string {
  runGit(env.root, ['commit', '--allow-empty', '-m', 'init']);
  const path = join(realpathSync(mkdtempSync(join(homedir(), 'tree-'))), 'tree');
  runGit(env.root, ['worktree', 'add', '-b', 'side', path]);
  seedDevflow(path, BASE);
  return path;
}

/** A git port whose owner check fails from the first checkout call on: every part then looks foreign-owned. */
function foreignOwner(): GitPort {
  const real = process.getuid?.() ?? 0;
  let foreign = false;
  vi.spyOn(process, 'getuid').mockImplementation(() => (foreign ? real + 1 : real));
  return {
    checkout: (cwd, timeoutMs) => {
      foreign = true;
      return git.checkout(cwd, timeoutMs);
    },
    isTracked: git.isTracked,
  };
}

describe('shell', () => {
  useHomeTrap();
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  describe('the old ledger and curation setup', () => {
    const claude = useFakeClaude();

    function ledger(root: string, bytes: string | Uint8Array): string {
      const dir = join(root, DEVFLOW_DIR, NAMES.curationDir);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'decisions.md');
      writeFileSync(file, bytes);
      return file;
    }

    function setupSwitch() {
      const env = createTestProject();
      const config = seedDevflow(env.root, BASE);
      const lifecycle = createLifecycle({ cwd: () => env.root, env: () => ({ PATH: claude().dir }), version: () => ok('2.1.300') });
      return { env, config, lifecycle };
    }

    test('installs without a switch and reports the code when the old ledger is unreadable', async () => {
      const { env, config, lifecycle } = setupSwitch();
      ledger(env.root, new Uint8Array([0xff]));

      expect(lifecycle.install(env.project)).toEqual(ok(undefined));

      expect(readFileSync(config, 'utf8')).toBe(BASE);
      expect(await lifecycle.doctor(env.project)).toMatchObject({ ok: true, value: { setup: 'CURATION_LEDGER_UNREADABLE' } });
    });

    test('leaves an earlier switch in place and reports the code when its ledger becomes unreadable', async () => {
      const { env, config, lifecycle } = setupSwitch();
      const file = ledger(env.root, 'An old note.');
      expect(lifecycle.install(env.project)).toEqual(ok(undefined));
      expect(readFileSync(config, 'utf8')).toContain('"curation": false');
      const time = statSync(config, { bigint: true }).mtimeNs;
      writeFileSync(file, new Uint8Array([0xff]));

      expect(lifecycle.install(env.project)).toEqual(ok(undefined));

      expect(statSync(config, { bigint: true }).mtimeNs).toBe(time);
      expect(await lifecycle.doctor(env.project)).toMatchObject({ ok: true, value: { setup: 'CURATION_LEDGER_UNREADABLE' } });
    });

    test.each(['readable', 'tracked'] as const)('allows the switch with a %s ledger, and restores the config', kind => {
      const { env, config, lifecycle } = setupSwitch();
      ledger(env.root, kind === 'readable' ? 'An old note.' : new Uint8Array([0xff]));
      if (kind === 'tracked') runGit(env.root, ['add', '-f', '--', `${DEVFLOW_DIR}/${NAMES.curationDir}/decisions.md`]);

      expect(lifecycle.install(env.project)).toEqual(ok(undefined));
      expect(readFileSync(config, 'utf8')).toContain('"curation": false');
      expect(lifecycle.uninstall(env.project)).toEqual(ok(undefined));

      expect(JSON.parse(readFileSync(config, 'utf8'))).not.toHaveProperty('features.curation');
    });

    test.each(['unreadable', 'git error'] as const)('leaves old curation on if the worker finds an %s', async kind => {
      const rig = createRig();
      const config = seedDevflow(rig.project.root, BASE);
      ledger(rig.project.root, kind === 'unreadable' ? new Uint8Array([0xff]) : 'An old note.');
      const checkedGit: GitPort = { ...git, isTracked: (root, rel, timeout) =>
        kind === 'git error' && rel === `${DEVFLOW_DIR}/${NAMES.curationDir}` ? err('IO_ERROR') : git.isTracked(root, rel, timeout),
      };

      expect(await rig.go({ git: checkedGit })).toMatchObject({ status: 'idle' });

      expect(readFileSync(config, 'utf8')).toBe(BASE);
    });

    test('keeps the old config when consent ends at the final checkout check', async () => {
      const rig = createRig();
      const root = rig.project.root;
      const config = seedDevflow(root, BASE);
      const path = join(root, 'fixture-consent.json');
      const grant = (state: 'on' | 'off') => writeFileSync(path, JSON.stringify({
        v: 1, all: true, bundle: 'fixture', projects: { [join(root, NAMES.gitDir)]: { state, id: 'a'.repeat(32), at: '2000-01-01T00:00:00.000Z' } },
      }), { mode: 0o600 });
      grant('on');
      let checks = 0;
      const checkedGit: GitPort = { ...git, isTracked: (cwd, rel, timeout) => {
        if (rel === join(DEVFLOW_DIR, DEVFLOW_CONFIG_FILE) && ++checks === 2) grant('off');
        return git.isTracked(cwd, rel, timeout);
      } };
      const env = () => ({ ...startEnv(rig.project), [NAMES.consentFileEnv]: path });

      expect(await rig.go({ git: checkedGit, env })).toMatchObject({ status: 'idle', reason: 'no-consent' });
      expect(checks).toBe(2);
      expect(readFileSync(config, 'utf8')).toBe(BASE);
      expect(existsSync(join(rig.project.curationDir, NAMES.errorLog))).toBe(false);
    });

    test.each(['uninstall', 'purge'])('names the kept config and its key on %s, without file text', action => {
      const { env, config, lifecycle } = setupSwitch();
      expect(lifecycle.install(env.project)).toEqual(ok(undefined));
      replaceWithCopy(config);
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      const run = action === 'purge' ? lifecycle.purgeParticipant.purge : lifecycle.uninstall;
      expect(run(env.project)).toEqual(ok(undefined));

      expect(stderr.mock.calls.map(([line]) => line)).toEqual([
        'Restore features.curation manually. Path: .devflow/config.json\n',
      ]);
    });
  });

  describe('the git port waits for the time that its caller gives', () => {
    test('the switch asks git with the one-second wait of a caller outside a hook', () => {
      const env = setup();
      seedDevflow(env.root, BASE);
      const waits: number[] = [];
      const watched: GitPort = {
        checkout: (cwd, timeoutMs) => {
          waits.push(timeoutMs);
          return git.checkout(cwd, timeoutMs);
        },
        isTracked: (root, rel, timeoutMs) => {
          waits.push(timeoutMs);
          return git.isTracked(root, rel, timeoutMs);
        },
      };

      expect(good(disableDevflow(env.project, env.root, envOf({ git: watched }))).kind).toBe('disabled');

      expect(GIT_TIMEOUT_MS).toBe(10_000);
      expect(waits).toHaveLength(4);
      expect(new Set(waits)).toEqual(new Set([GIT_TIMEOUT_MS]));
    });

    test('a wait that is spent or not a finite number starts no git process and refuses', () => {
      const env = setup();
      seedDevflow(env.root, BASE);
      expect(git.checkout(env.root, GIT_TIMEOUT_MS).ok).toBe(true);
      expect(git.isTracked(env.root, '.devflow/config.json', GIT_TIMEOUT_MS)).toEqual(ok(false));
      for (const wait of [0, 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(git.checkout(env.root, wait), `checkout ${wait}`).toMatchObject({ ok: false, error: { code: 'NOT_A_PROJECT' } });
        expect(git.isTracked(env.root, '.devflow/config.json', wait), `tracked ${wait}`)
          .toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });
      }
    });
  });

  // TP-139
  describe('TP-139 the switch guards before the read, records the intent and keeps other keys', () => {
    test('it asks git and checks the folders before it opens the config, then writes only the one key', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      const before = lstatSync(path, { bigint: true });
      const events: string[] = [];
      hookFs('openSync', args => {
        if (args[0] === path) events.push('open-config');
      });
      const watched: GitPort = {
        checkout: (cwd, timeoutMs) => {
          events.push('git-checkout');
          return git.checkout(cwd, timeoutMs);
        },
        isTracked: (root, rel, timeoutMs) => {
          events.push('git-tracked');
          return git.isTracked(root, rel, timeoutMs);
        },
      };

      const outcome = good(disableDevflow(env.project, env.root, envOf({ git: watched })));

      expect(outcome).toEqual({ kind: 'disabled', root: env.root, created: false });
      expect(events[0]).toBe('git-checkout');
      expect(events.indexOf('git-tracked')).toBeGreaterThan(-1);
      expect(events.indexOf('git-tracked')).toBeLessThan(events.indexOf('open-config'));
      expect(readFileSync(path, 'utf8')).toBe(DISABLED);
      expect(statSync(path).mode & 0o777).toBe(0o644);
      expect(readdirSync(join(env.root, DEVFLOW_DIR))).toEqual([DEVFLOW_CONFIG_FILE]);
      const written = lstatSync(path, { bigint: true });
      expect(written.ino).not.toBe(before.ino);
      expect(undoRows(env)).toEqual([{
        root: env.root, state: 'applied', root_dev: String(lstatSync(env.root, { bigint: true }).dev),
        root_ino: String(lstatSync(env.root, { bigint: true }).ino),
        dir_dev: String(lstatSync(join(env.root, DEVFLOW_DIR), { bigint: true }).dev),
        dir_ino: String(lstatSync(join(env.root, DEVFLOW_DIR), { bigint: true }).ino),
        config_dev: String(written.dev), config_ino: String(written.ino), config_created: 0, created_ms: T0,
      }]);
    });

    test('the undo intent, with the identities of the prior file, is committed before the rename', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      const before = lstatSync(path, { bigint: true });
      let atRename: readonly Record<string, unknown>[] = [];
      hookFs('renameSync', args => {
        if (args[1] === path) atRename = undoRows(env);
      });

      good(disableDevflow(env.project, env.root, envOf()));

      expect(atRename).toHaveLength(1);
      expect(atRename[0]).toMatchObject({
        root: env.root, state: 'intent', config_dev: String(before.dev), config_ino: String(before.ino), config_created: 0,
      });
    });

    test('a missing config file is created with that key alone and the row says so', () => {
      const env = setup();
      seedDevflow(env.root, null);

      const outcome = good(disableDevflow(env.project, env.root, envOf()));

      expect(outcome).toEqual({ kind: 'disabled', root: env.root, created: true });
      expect(JSON.parse(readFileSync(configOf(env.root), 'utf8'))).toEqual({ features: { curation: false } });
      expect(statSync(configOf(env.root)).mode & 0o777).toBe(0o600);
      expect(undoRows(env)).toMatchObject([{ state: 'applied', config_created: 1 }]);
    });
  });

  // TP-140
  describe('TP-140 absent devflow, an existing key, a full undo table and a busy database cause no write', () => {
    test('an absent .devflow folder changes nothing and records nothing', () => {
      const env = setup();
      expect(good(disableDevflow(env.project, env.root, envOf()))).toEqual({ kind: 'unchanged', reason: 'no-devflow' });
      expect(existsSync(join(env.root, DEVFLOW_DIR))).toBe(false);
      expect(undoRows(env)).toEqual([]);
    });

    test.each(['{"features": {"curation": true}}', '{"features": {"curation": false}}'])(
      'an explicit features.curation key in %s is a decision that stays', text => {
        const env = setup();
        const path = seedDevflow(env.root, text);
        expect(good(disableDevflow(env.project, env.root, envOf()))).toEqual({ kind: 'unchanged', reason: 'decided' });
        expect(readFileSync(path, 'utf8')).toBe(text);
        expect(undoRows(env)).toEqual([]);
      });

    test('a full undo table skips the work, leaves the config and allows a retry', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      raw(env, db => {
        for (let index = 0; index < MAX_UNDO_ROWS; index += 1) {
          db.prepare(`INSERT INTO devflow_undo (root, state, root_dev, root_ino, dir_dev, dir_ino, config_created, created_ms)
            VALUES (?, 'applied', '1', '2', '3', '4', 0, ?)`).run(`/elsewhere/${index}`, T0);
        }
      });

      expect(good(disableDevflow(env.project, env.root, envOf()))).toEqual({ kind: 'skipped', reason: 'full' });
      expect(readFileSync(path, 'utf8')).toBe(BASE);
      expect(readdirSync(join(env.root, DEVFLOW_DIR))).toEqual([DEVFLOW_CONFIG_FILE]);
      expect(undoRows(env)).toHaveLength(MAX_UNDO_ROWS);

      raw(env, db => { db.prepare('DELETE FROM devflow_undo WHERE root = ?').run('/elsewhere/0'); });
      expect(good(disableDevflow(env.project, env.root, envOf())).kind).toBe('disabled');
      expect(readFileSync(path, 'utf8')).toBe(DISABLED);
    });

    test('a busy database leaves the config unchanged and a retry works', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      const holder = new DatabaseSync(env.dbPath);
      holder.exec('BEGIN IMMEDIATE');
      try {
        expect(codeOfShell(disableDevflow(env.project, env.root, envOf({ busyMs: 0 })))).toBe('LOCK_BUSY');
        expect(readFileSync(path, 'utf8')).toBe(BASE);
        expect(undoRows(env)).toEqual([]);
      } finally {
        holder.exec('ROLLBACK');
        holder.close();
      }
      expect(good(disableDevflow(env.project, env.root, envOf())).kind).toBe('disabled');
    });

    test('TP-141 group write alone on the config and its folders does not refuse the switch', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      chmodSync(path, 0o664);
      chmodSync(join(env.root, DEVFLOW_DIR), 0o775);
      chmodSync(env.root, 0o775);
      expect(good(disableDevflow(env.project, env.root, envOf())).kind).toBe('disabled');
    });

    test('a disabled curation identity refuses the switch and changes nothing', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });
      expect(codeOfShell(disableDevflow(env.project, env.root, envOf()))).toBe('NOT_ACTIVE');
      expect(readFileSync(path, 'utf8')).toBe(BASE);
      expect(undoRows(env)).toEqual([]);
    });
  });

  // TP-141, TP-148 (the manual command that doctor offers)
  describe('TP-141 a guard failure leaves the config unchanged and offers the manual command', () => {
    interface Arranged {
      readonly start?: string;
      readonly over?: Partial<SwitchEnv>;
    }
    const cases: readonly (readonly [name: string, reason: Refusal, arrange: (env: Env, path: string) => Arranged | undefined])[] = [
      ['a symlinked config.json', 'unsafe-path', (env, path) => {
        const target = join(env.root, 'elsewhere.json');
        writeFileSync(target, BASE);
        rmSync(path);
        symlinkSync(target, path);
        return undefined;
      }],
      ['a hard-linked config.json', 'unsafe-path', (env, path) => {
        linkSync(path, join(env.root, 'alias.json'));
        return undefined;
      }],
      ['a symlinked .devflow folder', 'unsafe-path', env => {
        renameSync(join(env.root, DEVFLOW_DIR), join(env.root, 'moved'));
        symlinkSync(join(env.root, 'moved'), join(env.root, DEVFLOW_DIR));
        return undefined;
      }],
      ['a config.json that is a folder', 'unsafe-path', (_env, path) => {
        rmSync(path);
        mkdirSync(path);
        return undefined;
      }],
      ['a config.json that others can write', 'unsafe-path', (_env, path) => {
        chmodSync(path, 0o646);
        return undefined;
      }],
      ['a world-writable .devflow folder', 'unsafe-path', env => {
        chmodSync(join(env.root, DEVFLOW_DIR), 0o777);
        return undefined;
      }],
      ['a foreign-owned config.json', 'unsafe-path', () => ({ over: { git: foreignOwner() } })],
      ['a config.json that git tracks', 'tracked', env => {
        runGit(env.root, ['add', '-f', `${DEVFLOW_DIR}/${DEVFLOW_CONFIG_FILE}`]);
        return undefined;
      }],
      ['a config.json of 5,000 bytes', 'too-large', (_env, path) => {
        writeFileSync(path, ' '.repeat(5_000));
        return undefined;
      }],
      ['a config.json of exactly 4,096 bytes', 'too-large', (_env, path) => {
        writeFileSync(path, configOfSize(MAX_CONFIG_BYTES, '{}'));
        return undefined;
      }],
      ['a byte order mark', 'unparsable', (_env, path) => {
        writeFileSync(path, '﻿{}');
        return undefined;
      }],
      ['a repeated key', 'unparsable', (_env, path) => {
        writeFileSync(path, '{"a": 1, "a": 2}');
        return undefined;
      }],
      ['a parse error', 'unparsable', (_env, path) => {
        writeFileSync(path, '{"a":');
        return undefined;
      }],
      ['a top-level array', 'unparsable', (_env, path) => {
        writeFileSync(path, '[]');
        return undefined;
      }],
      ['a features value that is not an object', 'unparsable', (_env, path) => {
        writeFileSync(path, '{"features": 1}');
        return undefined;
      }],
      ['a checkout of another repository', 'not-in-project', () => {
        const other = emptyRoot(true);
        seedDevflow(other, BASE);
        return { start: other };
      }],
      ['a folder outside any repository', 'not-in-project', () => {
        const other = emptyRoot(false);
        seedDevflow(other, BASE);
        return { start: other };
      }],
    ];

    test.each(cases)('%s', (_name, reason, arrange) => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      const arranged = arrange(env, path) ?? {};
      const start = arranged.start ?? env.root;
      const folder = join(start, DEVFLOW_DIR);
      const before = snapshot(folder);

      const outcome = good(disableDevflow(env.project, start, envOf(arranged.over)));

      expect(outcome).toEqual({ kind: 'refused', reason, manual: MANUAL_DISABLE });
      expect(snapshot(folder)).toEqual(before);
      expect(undoRows(env)).toEqual([]);
    });

    test('TP-148 the refusal carries the command that doctor offers', () => {
      expect(MANUAL_DISABLE).toBe('In devflow 3, run `devflow curation --disable`.');
    });
  });

  // TP-142
  describe('TP-142 reads and temporary creation use no-follow guards and never write the project file', () => {
    test('a config that becomes a link between the guard and the read is refused', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      const victim = join(env.root, 'victim.json');
      writeFileSync(victim, BASE);
      let swapped = false;
      hookFs('openSync', args => {
        if (args[0] === path && !swapped) {
          swapped = true;
          rmSync(path);
          symlinkSync(victim, path);
        }
      });

      const outcome = good(disableDevflow(env.project, env.root, envOf()));

      expect(swapped).toBe(true);
      expect(outcome).toMatchObject({ kind: 'refused', reason: 'unsafe-path' });
      expect(readFileSync(victim, 'utf8')).toBe(BASE);
      expect(undoRows(env)).toEqual([]);
    });

    test('a link at the temporary name is never followed and nothing is written through it', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      const victim = join(env.root, 'victim.txt');
      writeFileSync(victim, 'victim');
      const temp = join(env.root, DEVFLOW_DIR, `${DEVFLOW_CONFIG_FILE}.testsuffix.tmp`);
      symlinkSync(victim, temp);

      const outcome = good(disableDevflow(env.project, env.root, envOf()));

      expect(outcome).toMatchObject({ kind: 'refused', reason: 'changed' });
      expect(readFileSync(victim, 'utf8')).toBe('victim');
      expect(lstatSync(temp).isSymbolicLink()).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(BASE);
      expect(undoRows(env)).toEqual([]);
    });

    test('the project config file is never opened, written, renamed or removed', () => {
      const env = setup();
      const dir = join(env.root, DEVFLOW_DIR);
      seedDevflow(env.root, BASE);
      const project = join(dir, 'project.json');
      writeFileSync(project, '{"features": {"curation": true}}');
      const stamp = statSync(project).mtimeMs;
      const touched: string[] = [];
      for (const name of ['openSync', 'renameSync', 'unlinkSync', 'linkSync'] as const) {
        hookFs(name, args => {
          for (const arg of args) if (arg === project) touched.push(name);
        });
      }

      good(disableDevflow(env.project, env.root, envOf()));

      expect(touched).toEqual([]);
      expect(readFileSync(project, 'utf8')).toBe('{"features": {"curation": true}}');
      expect(statSync(project).mtimeMs).toBe(stamp);
    });
  });

  // TP-143
  describe('TP-143 linked worktrees and subfolder starts switch only their verified checkout', () => {
    test('a start in a subfolder of a linked worktree changes that worktree and no other', () => {
      const env = setup();
      seedDevflow(env.root, BASE);
      const tree = addWorktree(env);
      mkdirSync(join(tree, 'sub'));

      const outcome = good(disableDevflow(env.project, join(tree, 'sub'), envOf()));

      expect(outcome).toEqual({ kind: 'disabled', root: tree, created: false });
      expect(readFileSync(configOf(tree), 'utf8')).toBe(DISABLED);
      expect(readFileSync(configOf(env.root), 'utf8')).toBe(BASE);
      expect(undoRows(env).map(row => row.root)).toEqual([tree]);
    });

    test('a start in a subfolder of the main checkout changes the main checkout only', () => {
      const env = setup();
      seedDevflow(env.root, BASE);
      const tree = addWorktree(env);
      mkdirSync(join(env.root, 'pkg'));

      const outcome = good(disableDevflow(env.project, join(env.root, 'pkg'), envOf()));

      expect(outcome).toEqual({ kind: 'disabled', root: env.root, created: false });
      expect(readFileSync(configOf(env.root), 'utf8')).toBe(DISABLED);
      expect(readFileSync(configOf(tree), 'utf8')).toBe(BASE);
    });
  });

  // TP-144
  describe('TP-144 the restore repeats every path, ownership, tracking, size, parse and identity guard', () => {
    interface Arranged {
      readonly over?: Partial<SwitchEnv>;
    }
    const cases: readonly (readonly [name: string, reason: Refusal, arrange: (env: Env, path: string) => Arranged | undefined])[] = [
      ['a config that became a link', 'unsafe-path', (env, path) => {
        const target = join(env.root, 'elsewhere.json');
        writeFileSync(target, readFileSync(path));
        rmSync(path);
        symlinkSync(target, path);
        return undefined;
      }],
      ['a config that others can now write', 'unsafe-path', (_env, path) => {
        chmodSync(path, 0o666);
        return undefined;
      }],
      ['a config that git now tracks', 'tracked', env => {
        runGit(env.root, ['add', '-f', `${DEVFLOW_DIR}/${DEVFLOW_CONFIG_FILE}`]);
        return undefined;
      }],
      ['a config that grew past the size cap', 'too-large', (_env, path) => {
        appendFileSync(path, ' '.repeat(5_000));
        return undefined;
      }],
      ['a config with a repeated key', 'unparsable', (_env, path) => {
        writeFileSync(path, '{"features": {"curation": false}, "features": {}}');
        return undefined;
      }],
      ['a config that another file replaced with the same bytes', 'changed', (_env, path) => {
        replaceWithCopy(path);
        return undefined;
      }],
      ['a .devflow folder that another folder replaced', 'changed', env => {
        const dir = join(env.root, DEVFLOW_DIR);
        const moved = join(env.root, 'moved');
        renameSync(dir, moved);
        mkdirSync(dir);
        chmodSync(dir, 0o755);
        cpSync(join(moved, DEVFLOW_CONFIG_FILE), join(dir, DEVFLOW_CONFIG_FILE));
        return undefined;
      }],
      ['a checkout that left the project', 'not-in-project', env => ({
        over: { git: { checkout: () => ok({ root: env.root, commonDir: '/elsewhere/.git' }), isTracked: git.isTracked } },
      })],
      ['a config with a foreign owner', 'unsafe-path', () => ({ over: { git: foreignOwner() } })],
    ];

    test.each(cases)('%s keeps the config and the undo row', (_name, reason, arrange) => {
      const env = setup();
      const path = disabledConfig(env);
      const arranged = arrange(env, path) ?? {};
      const folder = join(env.root, DEVFLOW_DIR);
      const before = snapshot(folder);

      const outcomes = good(restoreDevflow(env.project, envOf(arranged.over)));

      expect(outcomes).toEqual([{ root: env.root, kind: 'kept', reason }]);
      expect(snapshot(folder)).toEqual(before);
      expect(undoRows(env)).toMatchObject([{ root: env.root, state: 'applied' }]);
    });

    test('a disabled curation identity still restores, as uninstall needs', () => {
      const env = setup();
      const path = disabledConfig(env);
      raw(env, db => { db.exec('UPDATE identity SET enabled = 0, generation = generation + 1'); });

      expect(good(restoreDevflow(env.project, envOf()))).toEqual([{ root: env.root, kind: 'restored' }]);
      expect(readFileSync(path, 'utf8')).toBe(RESTORED);
      expect(undoRows(env)).toEqual([]);
    });
  });

  // TP-145
  describe('TP-145 the restore preserves user changes and removes only what the switch wrote', () => {
    test('an unchanged key is removed and every other key and its layout stay', () => {
      const env = setup();
      const path = disabledConfig(env);
      expect(good(restoreDevflow(env.project, envOf()))).toEqual([{ root: env.root, kind: 'restored' }]);
      expect(readFileSync(path, 'utf8')).toBe(RESTORED);
      expect(readdirSync(join(env.root, DEVFLOW_DIR))).toEqual([DEVFLOW_CONFIG_FILE]);
      expect(undoRows(env)).toEqual([]);
    });

    test('keys that the user added in place stay when the key is removed', () => {
      const env = setup();
      const path = disabledConfig(env);
      writeFileSync(path, '{\n  "reviewPublication": "auto",\n  "mine": 1,\n  "features": {"curation": false}\n}\n');
      expect(good(restoreDevflow(env.project, envOf())).map(outcome => outcome.kind)).toEqual(['restored']);
      expect(readFileSync(path, 'utf8')).toBe('{\n  "reviewPublication": "auto",\n  "mine": 1,\n  "features": {}\n}\n');
    });

    test('a file that the switch created and that holds that key alone is removed, and its folder stays', () => {
      const env = setup();
      const path = disabledConfig(env, null);
      expect(good(restoreDevflow(env.project, envOf()))).toEqual([{ root: env.root, kind: 'removed' }]);
      expect(existsSync(path)).toBe(false);
      expect(existsSync(join(env.root, DEVFLOW_DIR))).toBe(true);
      expect(undoRows(env)).toEqual([]);
    });

    test('a created file that gained a user key is rewritten and kept', () => {
      const env = setup();
      const path = disabledConfig(env, null);
      writeFileSync(path, '{"features":{"curation":false},"mine":1}');
      expect(good(restoreDevflow(env.project, envOf())).map(outcome => outcome.kind)).toEqual(['restored']);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ features: {}, mine: 1 });
    });

    test.each([
      ['a key that the user set to true', '{"features": {"curation": true}}'],
      ['a key that the user removed', '{"mine": 1}'],
    ])('%s is left as the user wrote it', (_name, text) => {
      const env = setup();
      const path = disabledConfig(env);
      writeFileSync(path, text);
      expect(good(restoreDevflow(env.project, envOf()))).toEqual([{ root: env.root, kind: 'unchanged' }]);
      expect(readFileSync(path, 'utf8')).toBe(text);
      expect(undoRows(env)).toEqual([]);
    });

    test('a config that the user deleted needs no restore and the row goes', () => {
      const env = setup();
      const path = disabledConfig(env);
      rmSync(path);
      expect(good(restoreDevflow(env.project, envOf()))).toEqual([{ root: env.root, kind: 'unchanged' }]);
      expect(existsSync(path)).toBe(false);
      expect(undoRows(env)).toEqual([]);
    });
  });

  // TP-146
  describe('TP-146 an interrupted switch cannot leave an undo that removes a user choice', () => {
    test('a failed rename leaves the config as it was, removes the temporary file and drops the row', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      hookFs('renameSync', args => {
        if (args[1] === path) throw systemError('EIO');
      });

      const outcome = good(disableDevflow(env.project, env.root, envOf()));

      expect(outcome).toMatchObject({ kind: 'refused', reason: 'unsafe-path' });
      expect(readdirSync(join(env.root, DEVFLOW_DIR))).toEqual([DEVFLOW_CONFIG_FILE]);
      expect(readFileSync(path, 'utf8')).toBe(BASE);
      expect(undoRows(env)).toEqual([]);
    });

    test('an intent that never reached the rename is dropped and never removes the key that the user wrote', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      const seen = lstatSync(path, { bigint: true });
      raw(env, db => {
        db.prepare(`INSERT INTO devflow_undo (root, state, root_dev, root_ino, dir_dev, dir_ino, config_dev, config_ino,
          config_created, created_ms) VALUES (?, 'intent', ?, ?, ?, ?, ?, ?, 0, ?)`).run(
          env.root, String(lstatSync(env.root, { bigint: true }).dev), String(lstatSync(env.root, { bigint: true }).ino),
          String(lstatSync(join(env.root, DEVFLOW_DIR), { bigint: true }).dev),
          String(lstatSync(join(env.root, DEVFLOW_DIR), { bigint: true }).ino), String(seen.dev), String(seen.ino), T0);
      });
      const mine = '{"features": {"curation": false}}';
      writeFileSync(path, mine);

      expect(good(restoreDevflow(env.project, envOf()))).toEqual([{ root: env.root, kind: 'dropped' }]);
      expect(readFileSync(path, 'utf8')).toBe(mine);
      expect(undoRows(env)).toEqual([]);
    });

    test('a crash after the rename and before the undo state commits leaves a row that removes nothing', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      const exec = DatabaseSync.prototype.exec;
      vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql === 'COMMIT' && readFileSync(path, 'utf8').includes('"curation"')) throw new Error('fixture crash');
        return exec.call(this, sql);
      });

      expect(codeOfShell(disableDevflow(env.project, env.root, envOf()))).toBe('INTERNAL');
      vi.restoreAllMocks();
      expect(readFileSync(path, 'utf8')).toBe(DISABLED);
      expect(undoRows(env)).toMatchObject([{ state: 'intent' }]);

      expect(good(restoreDevflow(env.project, envOf()))).toEqual([{ root: env.root, kind: 'dropped' }]);
      expect(readFileSync(path, 'utf8')).toBe(DISABLED);
      expect(undoRows(env)).toEqual([]);
    });
  });

  // TP-147
  describe('TP-147 disable and restore serialize the final check and the rename under one lock', () => {
    test('a restore that starts while the disable renames the file is busy and changes nothing', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      let during: ShellResult<unknown> | undefined;
      hookFs('renameSync', args => {
        if (args[1] === path) during = restoreDevflow(env.project, envOf({ busyMs: 0 }));
      });

      expect(good(disableDevflow(env.project, env.root, envOf())).kind).toBe('disabled');

      expect(during === undefined ? 'none' : codeOfShell(during)).toBe('LOCK_BUSY');
      expect(readFileSync(path, 'utf8')).toBe(DISABLED);
      expect(undoRows(env)).toMatchObject([{ state: 'applied' }]);
    });

    test('a disable that starts while the restore renames the file is busy and changes nothing', () => {
      const env = setup();
      disabledConfig(env);
      const tree = addWorktree(env);
      const treeText = readFileSync(configOf(tree), 'utf8');
      let during: ShellResult<unknown> | undefined;
      hookFs('renameSync', args => {
        if (args[1] === configOf(env.root)) during = disableDevflow(env.project, tree, envOf({ busyMs: 0 }));
      });

      expect(good(restoreDevflow(env.project, envOf())).map(outcome => outcome.kind)).toEqual(['restored']);

      expect(during === undefined ? 'none' : codeOfShell(during)).toBe('LOCK_BUSY');
      expect(readFileSync(configOf(tree), 'utf8')).toBe(treeText);
      expect(good(disableDevflow(env.project, tree, envOf())).kind).toBe('disabled');
    });

    test('a user edit between the plan and the final check is kept and nothing is written over it', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      const edited = '{\n  "reviewPublication": "manual"\n}\n';
      let tracked = 0;
      const racing: GitPort = {
        checkout: git.checkout,
        isTracked: (root, rel, timeoutMs) => {
          tracked += 1;
          if (tracked === 2) writeFileSync(path, edited);
          return git.isTracked(root, rel, timeoutMs);
        },
      };

      const outcome = good(disableDevflow(env.project, env.root, envOf({ git: racing })));

      expect(outcome).toMatchObject({ kind: 'refused', reason: 'changed' });
      expect(readFileSync(path, 'utf8')).toBe(edited);
      expect(readdirSync(join(env.root, DEVFLOW_DIR))).toEqual([DEVFLOW_CONFIG_FILE]);
      expect(undoRows(env)).toEqual([]);
    });

    test('a config that another file replaced between the plan and the final check is refused', () => {
      const env = setup();
      const path = seedDevflow(env.root, BASE);
      let checkouts = 0;
      const racing: GitPort = {
        checkout: (cwd, timeoutMs) => {
          checkouts += 1;
          if (checkouts === 2) replaceWithCopy(path);
          return git.checkout(cwd, timeoutMs);
        },
        isTracked: git.isTracked,
      };

      expect(good(disableDevflow(env.project, env.root, envOf({ git: racing })))).toMatchObject({ kind: 'refused', reason: 'changed' });
      expect(readFileSync(path, 'utf8')).toBe(BASE);
      expect(undoRows(env)).toEqual([]);
    });
  });
});
