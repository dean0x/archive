import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isProven, parseResults, readResults, recordProof, startProof, tableMismatches,
} from './helpers/probe-results.js';
import type { AgentClaim, ProofEntry, TaskLike } from './helpers/probe-results.js';

const test = (name: string, state: string): TaskLike => ({ type: 'test', name, result: { state } });
/** A test file with one suite, as the runner gives it to a hook. */
const fileOf = (...tasks: readonly TaskLike[]): TaskLike => ({
  type: 'suite', name: 'packages/invented.probe.ts', tasks: [{ type: 'suite', name: 'invented agent', tasks }],
});
const title = (name: string): string => `invented agent > ${name}`;

/** The claim of a file that reads sessions, and the claim of a file that starts our server. */
const READS: AgentClaim = {
  agent: 'codex', version: '1.2.3', signedIn: false,
  checks: { form: [title('reads')], typed: [title('reads'), title('marks')], change: [title('undoes')] },
};
const SERVES: AgentClaim = {
  agent: 'codex', version: '1.2.3', signedIn: false,
  checks: { wake: [title('stores red'), title('stores blue')], wayOut: [title('brings the lesson')] },
};
const READ_TESTS = ['reads', 'marks', 'undoes'];
const SERVE_TESTS = ['stores red', 'stores blue', 'brings the lesson'];
const passed = (names: readonly string[]) => names.map(name => test(name, 'pass'));

const NONE = { form: 'fail', typed: 'fail', change: 'fail', wake: 'fail', wayOut: 'fail' };
const WRITE = { ARCHIVE_PROOF_WRITE: '1' };

describe('the comparison of the table and the results', () => {
  const five = { form: 'pass', typed: 'pass', change: 'pass', wake: 'pass', wayOut: 'pass' } as const;
  const entry: ProofEntry = {
    agent: 'codex', version: '1.2.3', date: '2030-01-02', archive: '0.3.0', signedIn: false, checks: five,
  };
  const row = (key: 'claude-code' | 'codex', active: boolean, proof?: string) =>
    ({ key, active, ...(proof === undefined ? {} : { proof }) });
  const claude = row('claude-code', true);
  const NOT_PROVEN = 'codex is active with no five passes at its version';
  const NOT_ACTIVE = 'codex has five passes and is not active';

  it('accepts an active row with five passes at its version, and an inactive row with fewer', () => {
    expect(tableMismatches([claude, row('codex', true, '1.2.3')], [entry], {})).toEqual([]);
    expect(tableMismatches([claude, row('codex', false)], [{ ...entry, checks: { ...five, wake: 'fail' } }], {})).toEqual([]);
    expect(tableMismatches([claude, row('codex', false)], [], {})).toEqual([]);
  });

  it.each([
    ['no entry', [], '1.2.3'],
    ['a failed check', [{ ...entry, checks: { ...five, wake: 'fail' as const } }], '1.2.3'],
    ['passes of another version', [entry], '1.2.4'],
    ['no version in the row', [entry], undefined],
  ])('refuses an active row with %s', (_name, results, proof) => {
    expect(tableMismatches([claude, row('codex', true, proof)], results, {})).toContain(NOT_PROVEN);
  });

  it('refuses an inactive row with five passes, unless the list gives a reason', () => {
    expect(tableMismatches([claude, row('codex', false)], [entry], {})).toEqual([NOT_ACTIVE]);
    expect(tableMismatches([claude, row('codex', false)], [entry], { codex: 'Invented reason.' })).toEqual([]);
  });

  it('refuses a reason for a row that needs none', () => {
    const stale = 'codex has a reason to stay inactive, and needs none';

    expect(tableMismatches([claude, row('codex', true, '1.2.3')], [entry], { codex: 'Invented reason.' })).toEqual([stale]);
    expect(tableMismatches([claude, row('codex', false)], [], { codex: 'Invented reason.' })).toEqual([stale]);
  });

  it('takes Claude Code as the one row with no probe', () => {
    expect(tableMismatches([claude], [], {})).toEqual([]);
  });
});

describe('the hook of the runner', () => {
  const folder = mkdtempSync(join(tmpdir(), 'archive-results-hook-'));
  const path = join(folder, 'results.json');
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  describe('a suite of a probe', () => {
    it('reads', () => {});
    it.skip('marks', () => {});
    // As a probe file does: the runner gives the hook the task with the result of each test.
    afterAll(({}, suite) => recordProof(
      [{ ...READS, checks: { form: ['reads'], typed: ['reads', 'marks'] } }], suite, WRITE, path));
  });

  it('writes what the run showed', () => {
    expect(readResults(path).map(entry => entry.checks)).toEqual([{ ...NONE, form: 'pass' }]);
  });
});

describe('the results of the probes', () => {
  let folder = '';
  let path = '';
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'archive-results-'));
    path = join(folder, 'results.json');
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const checks = () => readResults(path).map(entry => entry.checks);

  it('writes one entry with five passes from two files whose tests all passed', () => {
    recordProof([READS], fileOf(...passed(READ_TESTS)), WRITE, path);
    expect(checks()).toEqual([{ ...NONE, form: 'pass', typed: 'pass', change: 'pass' }]);

    recordProof([SERVES], fileOf(...passed(SERVE_TESTS)), WRITE, path);

    expect(readResults(path)).toEqual([{
      agent: 'codex', version: '1.2.3', date: new Date().toISOString().slice(0, 10),
      archive: (JSON.parse(readFileSync(new URL('../packages/cli/package.json', import.meta.url), 'utf8')) as { version: string }).version,
      signedIn: false, checks: { form: 'pass', typed: 'pass', change: 'pass', wake: 'pass', wayOut: 'pass' },
    }]);
    expect(isProven(readResults(path)[0])).toBe(true);
  });

  it.each(['skip', 'run'])('gives no pass to a check with a test in the state %s', state => {
    recordProof([READS], fileOf(test('reads', 'pass'), test('marks', state), test('undoes', 'pass')), WRITE, path);

    expect(checks()).toEqual([{ ...NONE, form: 'pass', change: 'pass' }]);
    expect(isProven(readResults(path)[0])).toBe(false);
  });

  it('gives no pass to a check with a missing test, or with no test', () => {
    recordProof([{ ...READS, checks: { ...READS.checks, wake: [] } }], fileOf(...passed(['reads', 'undoes'])), WRITE, path);

    expect(checks()).toEqual([{ ...NONE, form: 'pass', change: 'pass' }]);
  });

  it('takes back each pass of a file when a later run of the same day fails, and keeps those of the other file', () => {
    recordProof([SERVES], fileOf(...passed(SERVE_TESTS)), WRITE, path);
    recordProof([READS], fileOf(...passed(READ_TESTS)), WRITE, path);
    recordProof([READS], fileOf(test('reads', 'fail'), ...passed(['marks', 'undoes'])), WRITE, path);

    expect(checks()).toEqual([{ ...NONE, wake: 'pass', wayOut: 'pass' }]);
  });

  const passes = passed(READ_TESTS);
  const inner = (state: string): TaskLike => ({ type: 'suite', name: 'inner', result: { state }, tasks: [] });
  it.each<readonly [string, TaskLike]>([
    ['a test that no check names failed', fileOf(...passes, test('ends each run', 'fail'))],
    ['a suite failed outside a test', fileOf(...passes, inner('fail'))],
    ['the file failed outside a test', { ...fileOf(...passes), result: { state: 'fail' } }],
  ])('gives no pass to a check of a file in which %s', (_name, file) => {
    recordProof([READS], file, WRITE, path);

    expect(checks()).toEqual([NONE]);
  });

  it('holds fail for the checks of a file from the start of its run, and keeps those of the other file', () => {
    recordProof([READS], fileOf(...passed(READ_TESTS)), WRITE, path);
    recordProof([SERVES], fileOf(...passed(SERVE_TESTS)), WRITE, path);

    startProof([SERVES], WRITE, path);

    expect(checks()).toEqual([{ ...NONE, form: 'pass', typed: 'pass', change: 'pass' }]);
  });

  // A hook that fails can not be part of this run, so a run of its own shows what the runner gives the hook.
  it.each([
    ['an inner beforeAll', "describe('inner', () => { beforeAll(fails); it('more', () => {}); });"],
    ['an inner afterAll', "describe('inner', () => { afterAll(fails); it('more', () => {}); });"],
    ['a beforeAll of the file', 'beforeAll(fails);'],
    ['a later afterAll of the file', 'afterAll(fails);'],
  ])('leaves no pass after a real run with %s that fails', (_name, hook) => {
    const before = fileOf(...passed(READ_TESTS));
    recordProof([READS], before, WRITE, path);
    const helper = fileURLToPath(new URL('./helpers/probe-results.ts', import.meta.url));
    const modules = fileURLToPath(new URL('../node_modules', import.meta.url));
    symlinkSync(modules, join(folder, 'node_modules'));
    const claim = { ...READS, checks: { form: ['reads'], typed: ['reads'], change: ['reads'] } };
    writeFileSync(join(folder, 'invented.test.mjs'), [
      "import { afterAll, beforeAll, describe, it } from 'vitest';",
      `import { recordProof, startProof } from ${JSON.stringify(helper)};`,
      `const claims = [${JSON.stringify(claim)}];`,
      `const at = [${JSON.stringify(WRITE)}, ${JSON.stringify(path)}];`,
      'const fails = () => { throw new Error("invented"); };',
      'startProof(claims, ...at);',
      'afterAll(({}, file) => recordProof(claims, file, ...at));',
      "it('reads', () => {});",
      hook, '',
    ].join('\n'));

    const run = spawnSync(process.execPath, [join(modules, 'vitest', 'vitest.mjs'), 'run', '--root', folder], {
      cwd: folder, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
    });

    expect([run.status, run.signal], run.stderr.slice(-2_000)).toEqual([1, null]);
    expect(checks()).toEqual([NONE]);
  }, 90_000);

  it.each([{ version: '1.2.2' }, { date: '2020-01-01' }, { archive: '0.0.1' }])(
    'drops an older entry of the agent with %j, and keeps the entry of another agent', older => {
      recordProof([SERVES], fileOf(...passed(SERVE_TESTS)), WRITE, path);
      const [present] = readResults(path);
      const other = { ...present!, ...older, agent: 'pi' as const };
      writeFileSync(path, JSON.stringify([{ ...present!, ...older }, other]));

      recordProof([READS], fileOf(...passed(READ_TESTS)), WRITE, path);

      expect(readResults(path)).toEqual([{ ...present!, checks: { ...NONE, form: 'pass', typed: 'pass', change: 'pass' } }, other]);
    },
  );

  it.each([{}, { ARCHIVE_PROOF_WRITE: '' }, { ARCHIVE_PROOF_WRITE: '0' }])('writes nothing with %j', env => {
    startProof([READS], env, path);
    recordProof([READS], fileOf(...passed(READ_TESTS)), env, path);

    expect(existsSync(path)).toBe(false);
    expect(readResults(path)).toEqual([]);
  });

  const good = {
    agent: 'codex', version: '1.2.3', date: '2030-01-02', archive: '0.3.0', signedIn: false,
    checks: { form: 'pass', typed: 'pass', change: 'pass', wake: 'pass', wayOut: 'pass' },
  };
  it.each([
    ['no list', {}],
    ['an unknown agent', [{ ...good, agent: 'invented' }]],
    ['a missing check', [{ ...good, checks: { form: 'pass' } }]],
    ['another verdict', [{ ...good, checks: { ...good.checks, wake: 'skip' } }]],
    ['another field', [{ ...good, path: '/invented/home' }]],
    ['a version that is a path', [{ ...good, version: '/invented/home' }]],
    ['two entries of one agent', [good, good]],
  ])('refuses a results file with %s', (_name, value) => {
    expect(() => parseResults(JSON.stringify(value))).toThrow('results.json');
    expect(parseResults(JSON.stringify([good]))).toEqual([good]);
  });
});
