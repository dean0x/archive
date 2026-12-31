import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isProven, parseResults, readResults, recordProof } from './helpers/probe-results.js';
import type { AgentClaim, TaskLike } from './helpers/probe-results.js';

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

  it.each(['fail', 'skip', 'run'])('gives no pass to a check with a test in the state %s', state => {
    recordProof([READS], fileOf(test('reads', 'pass'), test('marks', state), test('undoes', 'pass')), WRITE, path);

    expect(checks()).toEqual([{ ...NONE, form: 'pass', change: 'pass' }]);
    expect(isProven(readResults(path)[0])).toBe(false);
  });

  it('gives no pass to a check with a missing test, or with no test', () => {
    recordProof([{ ...READS, checks: { ...READS.checks, wake: [] } }], fileOf(...passed(['reads', 'undoes'])), WRITE, path);

    expect(checks()).toEqual([{ ...NONE, form: 'pass', change: 'pass' }]);
  });

  it('takes back a pass when a later run of the same day fails', () => {
    recordProof([READS], fileOf(...passed(READ_TESTS)), WRITE, path);
    recordProof([READS], fileOf(test('reads', 'fail'), ...passed(['marks', 'undoes'])), WRITE, path);

    expect(checks()).toEqual([{ ...NONE, change: 'pass' }]);
  });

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
