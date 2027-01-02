import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_TABLE } from '../packages/archive/src/agents/table.js';
import type { AgentRow } from '../packages/archive/src/agents/table.js';
import { probesReport } from '../scripts/probes-check.ts';
import {
  NOT_APPLICABLE, codeDrift, isProven, parseResults, readerCode, readResults, recordProof, startProof, tableMismatches,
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
    ({ key, active, mcp: 'command' as const, hook: 'none' as const, ...(proof === undefined ? {} : { proof }) });
  const claude = row('claude-code', true);
  const NOT_PROVEN = 'codex is active with no proof at its version';
  const NOT_ACTIVE = 'codex is proven and is not active';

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

/** The claim of an agent that can get no entry and no hook of ours: the last two checks have no test to name. */
const NO_WAY: AgentClaim = {
  agent: 'cline', version: '1.2.3', signedIn: false,
  checks: { ...READS.checks, wake: NOT_APPLICABLE, wayOut: NOT_APPLICABLE },
};
const MARKED = { form: 'pass', typed: 'pass', change: 'pass', wake: NOT_APPLICABLE, wayOut: NOT_APPLICABLE } as const;

describe('a check that can not apply to an agent', () => {
  let folder = '';
  let path = '';
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'archive-marked-'));
    path = join(folder, 'results.json');
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const entry: ProofEntry = {
    agent: 'cline', version: '1.2.3', date: '2030-01-02', archive: '0.3.0', signedIn: false, checks: MARKED,
  };
  type Ways = Pick<AgentRow, 'mcp' | 'hook'>;
  const row = (ways: Ways, active: boolean) => ({ key: 'cline' as const, active, proof: '1.2.3', ...ways });
  const none: Ways = { mcp: 'none', hook: 'none' };
  const WRONG = 'cline has a check marked not applicable, but its row can have an entry or a hook';
  const checks = () => readResults(path).map(one => one.checks);

  it('proves an agent with no entry and no hook by its three other checks', () => {
    expect(isProven(entry, none)).toBe(true);
    expect(tableMismatches([row(none, true)], [entry], {})).toEqual([]);
    expect(tableMismatches([row(none, false)], [entry], {})).toEqual(['cline is proven and is not active']);
    expect(isProven({ ...entry, checks: { ...MARKED, change: 'fail' } }, none)).toBe(false);
  });

  it.each<readonly [string, Ways]>([
    ['an entry', { mcp: 'insert', hook: 'none' }], ['a hook', { mcp: 'none', hook: 'present' }],
    ['an entry that is not known', { mcp: null, hook: 'none' }], ['a hook that is not known', { mcp: 'none', hook: null }],
  ])('does not count for a row with %s, which is an error of its own', (_name, ways) => {
    expect(isProven(entry, ways)).toBe(false);
    expect(tableMismatches([row(ways, false)], [entry], {})).toEqual([WRONG]);
    expect(tableMismatches([row(ways, true)], [entry], {})).toEqual(['cline is active with no proof at its version', WRONG]);
  });

  it.each([
    ['wake', { wake: 'pass' }],
    ['wayOut', { wayOut: 'pass' }],
    ['wake and wayOut', { wake: 'pass', wayOut: 'pass' }],
  ] as const)('rejects a pass for %s when there is no entry or hook', (_name, passes) => {
    const recorded = { ...entry, checks: { ...MARKED, ...passes } };

    expect.soft(tableMismatches([row(none, true)], [recorded], {})).toContain(
      'cline has a pass for wake or wayOut, but its row has no entry or hook',
    );
    expect(isProven(recorded, none)).toBe(false);
  });

  it('does not count for an agent with no row', () => {
    expect(isProven(entry, undefined)).toBe(false);
  });

  it('is in the results only as its fixed text, and only for the last two checks', () => {
    const with_ = (over: object) => JSON.stringify([{ ...entry, checks: { ...MARKED, ...over } }]);
    const { wake: _gone, ...missing } = MARKED;

    expect(parseResults(JSON.stringify([entry]))).toEqual([entry]);
    for (const text of [
      with_({ form: NOT_APPLICABLE }), with_({ typed: NOT_APPLICABLE }), with_({ change: NOT_APPLICABLE }),
      with_({ wake: 'not applicable' }), with_({ wake: `${NOT_APPLICABLE} at all` }),
      JSON.stringify([{ ...entry, checks: missing }]),
    ]) expect(() => parseResults(text)).toThrow('results.json');
  });

  it('is written for a row with no entry and no hook, after a run that passed', () => {
    recordProof([NO_WAY], fileOf(...passed(READ_TESTS)), WRITE, path);

    expect(checks()).toEqual([MARKED]);
    expect(isProven(readResults(path)[0], AGENT_TABLE.find(one => one.key === 'cline'))).toBe(true);
  });

  it.each<readonly [string, TaskLike]>([
    ['broke', fileOf(...passed(READ_TESTS), test('ends each run', 'fail'))],
    ['skipped each test', fileOf(...READ_TESTS.map(name => test(name, 'skip')))],
  ])('is not written for a run that %s', (_name, file) => {
    recordProof([NO_WAY], fileOf(...passed(READ_TESTS)), WRITE, path);

    recordProof([NO_WAY], file, WRITE, path);

    expect(checks()).toEqual([NONE]);
  });

  it('is not written at the start of a run', () => {
    startProof([NO_WAY], WRITE, path);

    expect(checks()).toEqual([NONE]);
  });

  it('is refused by the recorder for a row with an entry or a hook, which then writes nothing', () => {
    const claim: AgentClaim = { ...NO_WAY, agent: 'codex' };
    const refusal = 'codex can not mark a check as not applicable: its row can have an entry or a hook';

    expect(() => startProof([NO_WAY, claim], WRITE, path)).toThrow(refusal);
    expect(() => recordProof([claim], fileOf(...passed(READ_TESTS)), WRITE, path)).toThrow(refusal);
    expect(existsSync(path)).toBe(false);
  });

  it('counts in the check of the reader code as a pass does', () => {
    const named = { ...entry, code: 'a'.repeat(64) };

    expect(codeDrift([named], () => 'b'.repeat(64))).toEqual({ changed: ['cline'], unnamed: [] });
    expect(codeDrift([{ ...named, agent: 'codex' }], () => 'b'.repeat(64))).toEqual({ changed: [], unnamed: [] });
  });

  // The claims are in the probe files, which are not loaded here: they start the real programs.
  const PROBES = [
    '../packages/archive/test/probe/cline-crush-aider.probe.ts',
    '../packages/cli/test/probe/cline-crush-aider-server.probe.ts',
  ].map(name => readFileSync(new URL(name, import.meta.url), 'utf8'));

  it.each(['crush', 'cline', 'aider'] as const)('is marked by the claims of %s for just the checks that its row can not pass', agent => {
    const claims = PROBES.map(text => text.split(`agent: '${agent}', version:`)[1]?.split('\n}')[0] ?? '').join('\n');
    const ways = AGENT_TABLE.find(one => one.key === agent)!;
    const cannot = ways.mcp === 'none' && ways.hook === 'none' ? ['wake', 'wayOut'] : [];
    const names = Object.keys(MARKED);

    expect(names.filter(name => claims.includes(`${name}: NOT_APPLICABLE`))).toEqual(cannot);
    // No silent gap: each of the five checks has tests, or the mark.
    expect(names.filter(name => new RegExp(`\\b${name}: `, 'u').test(claims))).toEqual(names);
  });
});

/** An invented source folder. The reader of Codex reaches each file but the reader of Pi. */
const SOURCES: Readonly<Record<string, string>> = {
  'agents/codex.ts': [
    "// import { none } from './absent.js';",
    "import { sep } from 'node:path';",
    "import { err } from '@internal/contract';",
    "import { row } from './rows.js';",
    "import type { Line } from '../parser/lines.js';",
    "export * from './more.js';", '',
  ].join('\n'),
  'agents/rows.ts': "import { deep } from '../deep.js';\nexport const row = deep;\n",
  'agents/more.ts': 'export const more = 1;\n',
  'agents/pi.ts': "import { row } from './rows.js';\n",
  'parser/lines.ts': 'export type Line = string;\n',
  // A cycle back to a file that the walk has seen.
  'deep.ts': "import type { row } from './agents/rows.js';\nexport const deep = 1;\n",
};

function writeSources(folder: string, files: Readonly<Record<string, string>>): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), text);
  }
  return folder;
}

describe('the reader code of a pass', () => {
  let folder = '';
  let src = '';
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'archive-code-'));
    src = writeSources(join(folder, 'src'), SOURCES);
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const change = (name: string, text: string) => writeSources(src, { [name]: text });

  it.each(['agents/codex.ts', 'agents/rows.ts', 'agents/more.ts', 'parser/lines.ts', 'deep.ts'])(
    'gives another digest after a changed byte in %s', name => {
      const before = readerCode('codex', src);

      change(name, `${SOURCES[name]} `);

      expect(before).toMatch(/^[0-9a-f]{64}$/u);
      expect(readerCode('codex', src)).not.toBe(before);
    });

  it('gives the same digest after a change in a module that the reader does not reach', () => {
    const before = readerCode('codex', src);

    change('agents/pi.ts', 'export const changed = 2;\n');

    expect(readerCode('codex', src)).toBe(before);
  });

  it('gives the same digest in another folder, and with CRLF line ends', () => {
    const other = writeSources(join(folder, 'other'),
      Object.fromEntries(Object.entries(SOURCES).map(([name, text]) => [name, text.replaceAll('\n', '\r\n')])));

    expect(readerCode('codex', other)).toBe(readerCode('codex', src));
  });

  it('gives another digest when a module moves, with the same texts', () => {
    const before = readerCode('codex', src);

    change('agents/moved.ts', SOURCES['agents/more.ts']!);
    change('agents/codex.ts', SOURCES['agents/codex.ts']!.replace('./more.js', './moved.js'));
    const moved = readerCode('codex', src);
    change('agents/codex.ts', SOURCES['agents/codex.ts']!);

    expect(moved).not.toBe(before);
    expect(readerCode('codex', src)).toBe(before);
  });

  it.each(['./absent.js', '../../outside.js'])('fails for the import %s that it can not resolve', specifier => {
    writeSources(folder, { 'outside.ts': 'export const outside = 1;\n' });

    change('agents/more.ts', `import '${specifier}';\n`);

    expect(() => readerCode('codex', src)).toThrow(`cannot resolve the import '${specifier}' of agents/more.ts`);
  });

  it('fails for a walk over its bound of modules', () => {
    const chain = Array.from({ length: 600 }, (_, at) => [`chain/m${at}.ts`, `import './m${at + 1}.js';\n`]);
    writeSources(src, { ...Object.fromEntries(chain), 'chain/m600.ts': '' });

    change('agents/more.ts', "import '../chain/m0.js';\n");

    expect(() => readerCode('codex', src)).toThrow('more than 500 modules');
  });

  it('fails for an agent with no reader', () => {
    expect(() => readerCode('copilot-cli', src)).toThrow('copilot-cli has no reader module');
  });

  it('reads the code of the readers with a probe whose rows are not active yet', () => {
    for (const key of ['opencode', 'goose', 'crush', 'cline', 'aider'] as const) {
      expect(readerCode(key)).toMatch(/^[0-9a-f]{64}$/u);
    }
  });

  it('reads the code of each active agent with a probe', () => {
    const probed = AGENT_TABLE.filter(row => row.active && row.key !== 'claude-code');

    expect(probed.length).toBeGreaterThan(0);
    for (const { key } of probed) expect(readerCode(key)).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('names the code that the run loaded, not an edit during the run', () => {
    const path = join(folder, 'results.json');
    const atStart = readerCode('codex', src);

    startProof([READS], WRITE, path, src);
    expect(readResults(path)[0]?.code).toBe(atStart);
    change('agents/codex.ts', 'export const changed = 2;\n');
    recordProof([READS], fileOf(...passed(READ_TESTS)), WRITE, path, src);

    expect(readResults(path)[0]?.code).toBe(atStart);
  });

  const five = { form: 'pass', typed: 'pass', change: 'pass', wake: 'pass', wayOut: 'pass' } as const;
  const pass = (agent: ProofEntry['agent'], code?: string): ProofEntry => ({
    agent, version: '1.2.3', date: '2030-01-02', archive: '0.3.0', signedIn: false, checks: five,
    ...(code === undefined ? {} : { code }),
  });

  it('lists the passes of another code, and the passes with no digest', () => {
    const results = [
      pass('codex', 'a'.repeat(64)), pass('pi', 'b'.repeat(64)), pass('kimi-code'),
      { ...pass('qwen-code', 'b'.repeat(64)), checks: { ...five, wake: 'fail' as const } },
      { ...pass('gemini-cli'), checks: { ...five, wake: 'fail' as const } },
    ];

    expect(codeDrift(results, () => 'a'.repeat(64))).toEqual({ changed: ['pi'], unnamed: ['kimi-code'] });
  });
});

describe('the check of the probes before a release', () => {
  const table = [{ key: 'codex', active: true }, { key: 'pi', active: false }] as const;
  const CHANGED = 'Reader code changed after the pass:';
  const UNNAMED = 'Pass with no reader code, so a change of the reader does not show:';

  it('prints both lists, and ends with 1 for a changed reader of an active agent', () => {
    expect(probesReport(table, { changed: ['codex', 'pi'], unnamed: ['kimi-code'] })).toEqual({
      lines: [`${CHANGED} codex (active), pi (not active).`, `${UNNAMED} kimi-code (not active).`], exitCode: 1,
    });
  });

  it.each([
    ['nothing to report', { changed: [], unnamed: [] }],
    ['a changed reader of an inactive agent', { changed: ['pi'], unnamed: [] }],
    ['an active agent with no digest', { changed: [], unnamed: ['codex'] }],
  ] as const)('ends with 0 for %s', (_name, drift) => {
    expect(probesReport(table, drift).exitCode).toBe(0);
  });

  it('says none for an empty list', () => {
    expect(probesReport(table, { changed: [], unnamed: [] }).lines).toEqual([`${CHANGED} none.`, `${UNNAMED} none.`]);
  });

  // The results of the repository can say 0 or 1. This run shows that Node runs the script from the sources.
  it('runs from the sources', () => {
    const run = spawnSync(process.execPath, ['scripts/probes-check.ts'], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
    });

    expect(run.signal).toBe(null);
    expect([0, 1]).toContain(run.status);
    expect(run.stdout.split('\n').map(line => line.split(':')[0])).toEqual([CHANGED.slice(0, -1), UNNAMED.slice(0, -1), '']);
  }, 90_000);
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
      signedIn: false, code: readerCode('codex'),
      checks: { form: 'pass', typed: 'pass', change: 'pass', wake: 'pass', wayOut: 'pass' },
    }]);
    expect(isProven(readResults(path)[0], AGENT_TABLE.find(one => one.key === 'codex'))).toBe(true);
  });

  it.each(['skip', 'run'])('gives no pass to a check with a test in the state %s', state => {
    recordProof([READS], fileOf(test('reads', 'pass'), test('marks', state), test('undoes', 'pass')), WRITE, path);

    expect(checks()).toEqual([{ ...NONE, form: 'pass', change: 'pass' }]);
    expect(isProven(readResults(path)[0], AGENT_TABLE.find(one => one.key === 'codex'))).toBe(false);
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

  it.each([
    ['another version', { version: '1.2.2' }], ['another day', { date: '2020-01-01' }],
    ['another version of our package', { archive: '0.0.1' }], ['another reader code', { code: '0'.repeat(64) }],
    ['no reader code', { code: undefined }],
  ])(
    'drops an older entry of the agent with %s, and keeps the entry of another agent', (_name, older) => {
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
    ['a short digest', [{ ...good, code: 'a'.repeat(63) }]],
    ['a long digest', [{ ...good, code: 'a'.repeat(65) }]],
    ['a digest in upper case', [{ ...good, code: 'A'.repeat(64) }]],
    ['a digest that is a path', [{ ...good, code: '/invented/home' }]],
    ['a digest that is not a string', [{ ...good, code: null }]],
    ['a digest and another field', [{ ...good, code: 'a'.repeat(64), path: '/invented/home' }]],
  ])('refuses a results file with %s', (_name, value) => {
    expect(() => parseResults(JSON.stringify(value))).toThrow('results.json');
    expect(parseResults(JSON.stringify([good]))).toEqual([good]);
  });

  it('accepts an entry with a digest', () => {
    const named = { ...good, code: '0123456789abcdef'.repeat(4) };

    expect(parseResults(JSON.stringify([named]))).toEqual([named]);
  });
});
