import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SOURCE_KEYS } from '@internal/contract';
import type { AgentRow } from '../../packages/archive/src/agents/table.js';

/**
 * The results of the probes of the real agent programs: one entry for each agent, with the five checks. A probe file
 * says which of its tests prove which check, and only a run with `ARCHIVE_PROOF_WRITE=1` writes the file: at its start
 * and at its end. A test of the table compares it with the active rows.
 */

export const RESULTS_FILE = fileURLToPath(new URL('../../packages/archive/test/probe/results.json', import.meta.url));
const CHECK_NAMES = ['form', 'typed', 'change', 'wake', 'wayOut'] as const;
export type CheckName = (typeof CHECK_NAMES)[number];
export type Verdict = 'pass' | 'fail';
type Checks = Readonly<Record<CheckName, Verdict>>;

export interface ProofEntry {
  readonly agent: AgentRow['key'];
  /** The version of the agent program. */
  readonly version: string;
  readonly date: string;
  /** The version of our package. */
  readonly archive: string;
  /** Did a run use the sign-in of a person? */
  readonly signedIn: boolean;
  readonly checks: Checks;
}

/** What one probe file proves for one agent. A title is the names of the suites and of the test, joined with ` > `. */
export interface AgentClaim {
  readonly agent: AgentRow['key'];
  readonly version: string;
  readonly signedIn: boolean;
  readonly checks: Partial<Readonly<Record<CheckName, readonly string[]>>>;
}

/** The parts of a task of the runner that this module reads. */
export interface TaskLike {
  readonly type: string;
  readonly name: string;
  readonly result?: { readonly state?: string } | undefined;
  readonly tasks?: readonly TaskLike[];
}

/**
 * What does not fit between the table and the results, in both directions. An active row needs five passes at the
 * version in its `proof`. A row with five passes is active, unless `heldBack` gives the reason. Claude Code has no probe:
 * its tests are the ones of this repository.
 */
export function tableMismatches(
  table: readonly Pick<AgentRow, 'key' | 'active' | 'proof'>[], results: readonly ProofEntry[],
  heldBack: Partial<Readonly<Record<AgentRow['key'], string>>>,
): readonly string[] {
  return table.filter(row => row.key !== 'claude-code').flatMap(({ key, active, proof }) => {
    const entry = results.find(one => one.agent === key);
    const proven = isProven(entry);
    const held = heldBack[key] !== undefined;
    return [
      ...(active && !(proven && entry?.version === proof) ? [`${key} is active with no five passes at its version`] : []),
      ...(!active && proven && !held ? [`${key} has five passes and is not active`] : []),
      ...(held && (active || !proven) ? [`${key} has a reason to stay inactive, and needs none`] : []),
    ];
  });
}

/** The titles of tests of one suite. */
export const inSuite = (suite: string, ...tests: readonly string[]): readonly string[] =>
  tests.map(test => `${suite} > ${test}`);

export const isProven = (entry: ProofEntry | undefined): boolean =>
  entry !== undefined && CHECK_NAMES.every(name => entry.checks[name] === 'pass');

const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,32})?$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const FIELDS = ['agent', 'archive', 'checks', 'date', 'signedIn', 'version'];

const hasFields = (value: unknown, fields: readonly string[]): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
  && Object.keys(value).toSorted().join() === fields.toSorted().join();
const matches = (value: unknown, form: RegExp): boolean => typeof value === 'string' && form.test(value);

function isEntry(value: unknown): value is ProofEntry {
  if (!hasFields(value, FIELDS)) return false;
  const checks = value['checks'];
  return SOURCE_KEYS.some(key => key === value['agent']) && matches(value['version'], VERSION)
    && matches(value['archive'], VERSION) && matches(value['date'], DATE) && typeof value['signedIn'] === 'boolean'
    && hasFields(checks, CHECK_NAMES) && Object.values(checks).every(one => one === 'pass' || one === 'fail');
}

/** The entries of a results file. It throws for another form, so a file with a path or a text of a run fails. */
export function parseResults(text: string): readonly ProofEntry[] {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value) || !value.every(isEntry) || new Set(value.map(entry => entry.agent)).size !== value.length) {
    throw new Error('results.json does not have the form of the probe results');
  }
  return value;
}

/** No file is no result. */
export function readResults(path: string = RESULTS_FILE): readonly ProofEntry[] {
  try {
    return parseResults(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Each title of a test below these tasks, and whether each test of that title ran and passed. */
function outcomes(tasks: readonly TaskLike[], suites: string, found: Map<string, boolean>): ReadonlyMap<string, boolean> {
  for (const task of tasks) {
    const title = `${suites}${task.name}`;
    if (task.type === 'test') found.set(title, (found.get(title) ?? true) && task.result?.state === 'pass');
    else outcomes(task.tasks ?? [], `${title} > `, found);
  }
  return found;
}

/** A test that failed, or a suite that failed outside a test, also the file itself. */
const failed = (task: TaskLike): boolean => task.result?.state === 'fail' || (task.tasks ?? []).some(failed);

/** A check passes only if it has a test, each of its tests ran and passed, and nothing of the file failed. */
function verdicts(claim: AgentClaim, passed: ReadonlyMap<string, boolean>, broken: boolean): Partial<Checks> {
  return Object.fromEntries(Object.entries(claim.checks).map(([name, titles]) =>
    [name, !broken && titles.length > 0 && titles.every(title => passed.get(title) === true) ? 'pass' : 'fail']));
}

const archiveVersion = (): string =>
  (JSON.parse(readFileSync(new URL('../../packages/cli/package.json', import.meta.url), 'utf8')) as { version: string }).version;

/**
 * Write `fail` for the checks of one probe file, before its first test. A run that stops before its end then leaves no
 * pass of an older run.
 */
export function startProof(
  claims: readonly AgentClaim[], env: NodeJS.ProcessEnv = process.env, path: string = RESULTS_FILE,
): void {
  recordProof(claims, { type: 'suite', name: '' }, env, path);
}

/**
 * Write what the tests of one probe file showed. The checks of this file replace their old values in the entry of the
 * same agent, version, day and version of our package. Any other entry of the agent goes.
 */
export function recordProof(
  claims: readonly AgentClaim[], file: TaskLike, env: NodeJS.ProcessEnv = process.env, path: string = RESULTS_FILE,
): void {
  if (env['ARCHIVE_PROOF_WRITE'] !== '1') return;
  const passed = outcomes(file.tasks ?? [], '', new Map());
  const broken = failed(file);
  const date = new Date().toISOString().slice(0, 10);
  const archive = archiveVersion();
  let entries = readResults(path);
  for (const claim of claims) {
    const { agent, version, signedIn } = claim;
    const same = entries.find(entry =>
      entry.agent === agent && entry.version === version && entry.date === date && entry.archive === archive);
    const checks: Checks = {
      form: 'fail', typed: 'fail', change: 'fail', wake: 'fail', wayOut: 'fail', ...same?.checks,
      ...verdicts(claim, passed, broken),
    };
    entries = [...entries.filter(entry => entry.agent !== agent), { agent, version, date, archive, signedIn, checks }];
  }
  const sorted = entries.toSorted((a, b) => SOURCE_KEYS.indexOf(a.agent) - SOURCE_KEYS.indexOf(b.agent));
  writeFileSync(path, `${JSON.stringify(parseResults(JSON.stringify(sorted)), null, 2)}\n`);
}
