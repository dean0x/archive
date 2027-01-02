import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCE_KEYS } from '@internal/contract';
import ts from 'typescript';
// With its `.ts` name, so that Node runs the check of the probes from the sources.
import { AGENT_TABLE } from '../../packages/archive/src/agents/table.ts';
import type { AgentRow } from '../../packages/archive/src/agents/table.js';

/**
 * The results of the probes of the real agent programs: one entry for each agent, with the five checks. A probe file
 * says which of its tests prove which check, and only a run with `ARCHIVE_PROOF_WRITE=1` writes the file: at its start
 * and at its end. A test of the table compares it with the active rows. An entry also names the reader code of its run,
 * so a later change of a reader shows. An agent with no entry and no hook of ours can never pass `wake` and `wayOut`:
 * its results say so with one fixed text.
 */

export const RESULTS_FILE = fileURLToPath(new URL('../../packages/archive/test/probe/results.json', import.meta.url));
const ARCHIVE_SRC = fileURLToPath(new URL('../../packages/archive/src/', import.meta.url));
/** The module of each agent that has a probe, below `src`. */
const READER_MODULES: Partial<Readonly<Record<AgentRow['key'], string>>> = {
  codex: 'agents/codex.ts', pi: 'agents/pi.ts', 'kimi-code': 'agents/kimi.ts', 'qwen-code': 'agents/qwen.ts',
  'gemini-cli': 'agents/gemini.ts', goose: 'agents/goose.ts', opencode: 'agents/opencode.ts', crush: 'agents/crush.ts',
  cline: 'agents/cline.ts', aider: 'agents/aider.ts',
};
const MAX_MODULES = 500;
const CHECK_NAMES = ['form', 'typed', 'change', 'wake', 'wayOut'] as const;
export type CheckName = (typeof CHECK_NAMES)[number];
/** The checks that need an entry or a hook of ours in the agent program. */
const ENTRY_CHECKS = ['wake', 'wayOut'] as const;
type EntryCheck = (typeof ENTRY_CHECKS)[number];
/** The one value of such a check, and of its claim, for an agent that can get neither. No other text is a value. */
export const NOT_APPLICABLE = 'not applicable: no entry and no hook';
export type Verdict = 'pass' | 'fail';
type Checks = Readonly<Record<Exclude<CheckName, EntryCheck>, Verdict> & Record<EntryCheck, Verdict | typeof NOT_APPLICABLE>>;
type Claimed = Record<Exclude<CheckName, EntryCheck>, readonly string[]>
  & Record<EntryCheck, readonly string[] | typeof NOT_APPLICABLE>;
/** The facts of a table row that say whether the agent can get an entry or a hook. */
type Ways = Pick<AgentRow, 'mcp' | 'hook'>;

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
  /** The digest of the reader code of the run, see `readerCode`. An entry of an older run has none. */
  readonly code?: string;
}

/** What one probe file proves for one agent. A title is the names of the suites and of the test, joined with ` > `. */
export interface AgentClaim {
  readonly agent: AgentRow['key'];
  readonly version: string;
  readonly signedIn: boolean;
  readonly checks: Partial<Readonly<Claimed>>;
}

/** The parts of a task of the runner that this module reads. */
export interface TaskLike {
  readonly type: string;
  readonly name: string;
  readonly result?: { readonly state?: string } | undefined;
  readonly tasks?: readonly TaskLike[];
}

/** A value that is not known (`null`) is not `none`. */
const canGetNeither = (row: Ways | undefined): boolean => row?.mcp === 'none' && row.hook === 'none';

/**
 * What does not fit between the table and the results, in both directions. An active row needs a proven entry at the
 * version in its `proof`. A row with a proven entry is active, unless `heldBack` gives the reason. A check that is marked
 * not applicable needs a row with no entry and no hook. Such a row cannot pass an entry check. Claude Code has no
 * probe: its tests are the ones of this repository.
 */
export function tableMismatches(
  table: readonly Pick<AgentRow, 'key' | 'active' | 'proof' | 'mcp' | 'hook'>[], results: readonly ProofEntry[],
  heldBack: Partial<Readonly<Record<AgentRow['key'], string>>>,
): readonly string[] {
  return table.filter(row => row.key !== 'claude-code').flatMap(row => {
    const { key, active, proof } = row;
    const entry = results.find(one => one.agent === key);
    const proven = isProven(entry, row);
    const held = heldBack[key] !== undefined;
    const marked = ENTRY_CHECKS.some(name => entry?.checks[name] === NOT_APPLICABLE);
    const passed = ENTRY_CHECKS.some(name => entry?.checks[name] === 'pass');
    return [
      ...(active && !(proven && entry?.version === proof) ? [`${key} is active with no proof at its version`] : []),
      ...(!active && proven && !held ? [`${key} is proven and is not active`] : []),
      ...(held && (active || !proven) ? [`${key} has a reason to stay inactive, and needs none`] : []),
      ...(marked && !canGetNeither(row)
        ? [`${key} has a check marked not applicable, but its row can have an entry or a hook`] : []),
      ...(passed && canGetNeither(row)
        ? [`${key} has a pass for wake or wayOut, but its row has no entry or hook`] : []),
    ];
  });
}

/** The titles of tests of one suite. */
export const inSuite = (suite: string, ...tests: readonly string[]): readonly string[] =>
  tests.map(test => `${suite} > ${test}`);

/** Each check passes, except the entry checks for a row with no entry and no hook. */
export const isProven = (entry: ProofEntry | undefined, row: Ways | undefined): boolean =>
  entry !== undefined && CHECK_NAMES.every(name =>
    entry.checks[name] === (canGetNeither(row) && ENTRY_CHECKS.some(check => check === name) ? NOT_APPLICABLE : 'pass'));

const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,32})?$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const FIELDS = ['agent', 'archive', 'checks', 'date', 'signedIn', 'version'];

const hasFields = (value: unknown, fields: readonly string[]): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
  && Object.keys(value).toSorted().join() === fields.toSorted().join();
const matches = (value: unknown, form: RegExp): boolean => typeof value === 'string' && form.test(value);
const isVerdict = ([name, value]: readonly [string, unknown]): boolean =>
  value === 'pass' || value === 'fail' || (value === NOT_APPLICABLE && ENTRY_CHECKS.some(one => one === name));

function isEntry(value: unknown): value is ProofEntry {
  if (!hasFields(value, FIELDS) && !(hasFields(value, [...FIELDS, 'code']) && matches(value['code'], DIGEST))) {
    return false;
  }
  const checks = value['checks'];
  return SOURCE_KEYS.some(key => key === value['agent']) && matches(value['version'], VERSION)
    && matches(value['archive'], VERSION) && matches(value['date'], DATE) && typeof value['signedIn'] === 'boolean'
    && hasFields(checks, CHECK_NAMES) && Object.entries(checks).every(isVerdict);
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

/**
 * A check passes only if it has a test, each of its tests ran and passed, and nothing of the file failed. The mark of a
 * check that does not apply is written only for such a run in which a test of the claim passed, so a run that only
 * started, or that skipped the agent, writes `fail`.
 */
function verdicts(claim: AgentClaim, passed: ReadonlyMap<string, boolean>, broken: boolean): Partial<Checks> {
  const ran = !broken && Object.values(claim.checks).some(titles =>
    titles !== NOT_APPLICABLE && titles.some(title => passed.get(title) === true));
  return Object.fromEntries(Object.entries(claim.checks).map(([name, titles]) => {
    if (titles === NOT_APPLICABLE) return [name, ran ? NOT_APPLICABLE : 'fail'];
    return [name, !broken && titles.length > 0 && titles.every(title => passed.get(title) === true) ? 'pass' : 'fail'];
  }));
}

const archiveVersion = (): string =>
  (JSON.parse(readFileSync(new URL('../../packages/cli/package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** Each static import and re-export of a module, also one of types only. */
const staticImports = (name: string, text: string): readonly string[] =>
  ts.createSourceFile(name, text, ts.ScriptTarget.Latest).statements.flatMap(statement =>
    (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))
      && statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)
      ? [statement.moduleSpecifier.text] : []);

/** The module below `src` that a relative import of `from` names. A `.js` name is the `.ts` file of the sources. */
function importedModule(src: string, from: string, specifier: string): string {
  const path = resolve(src, dirname(from), specifier.replace(/\.js$/u, '.ts'));
  const name = relative(src, path).split(sep).join('/');
  if (name.startsWith('../') || !existsSync(path)) {
    throw new Error(`cannot resolve the import '${specifier}' of ${from}`);
  }
  return name;
}

/**
 * The SHA-256 of the reader code of an agent: its reader module and each module of `src` that it reaches by static
 * imports, each with its path below `src` and its text with LF line ends. A package is not part of it.
 */
export function readerCode(agent: AgentRow['key'], src: string = ARCHIVE_SRC): string {
  const entry = READER_MODULES[agent];
  if (entry === undefined) throw new Error(`${agent} has no reader module`);
  const texts = new Map<string, string>();
  const names = new Set([entry]);
  // A set also visits what the loop adds, and each name one time.
  for (const name of names) {
    const text = readFileSync(join(src, name), 'utf8').replaceAll('\r\n', '\n');
    texts.set(name, text);
    for (const specifier of staticImports(name, text)) {
      if (specifier.startsWith('.')) names.add(importedModule(src, name, specifier));
    }
    if (names.size > MAX_MODULES) throw new Error(`the reader code of ${agent} has more than ${MAX_MODULES} modules`);
  }
  const sorted = [...names].toSorted().map(name => [name, texts.get(name)]);
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

const loaded = new Map<string, string>();

/** The digest of the first look of this process: the code that the run loaded, not an edit during the run. */
function codeOfRun(agent: AgentRow['key'], src: string): string {
  const key = JSON.stringify([src, agent]);
  const code = loaded.get(key) ?? readerCode(agent, src);
  loaded.set(key, code);
  return code;
}

/**
 * The agents with a proven entry of another reader code than the one of today, and those whose proof names no code.
 */
export function codeDrift(
  results: readonly ProofEntry[], codeToday: (agent: AgentRow['key']) => string = readerCode,
  table: readonly Pick<AgentRow, 'key' | 'mcp' | 'hook'>[] = AGENT_TABLE,
): Readonly<Record<'changed' | 'unnamed', readonly AgentRow['key'][]>> {
  const passes = results.filter(entry => isProven(entry, table.find(row => row.key === entry.agent)));
  return {
    changed: passes.filter(({ agent, code }) => code !== undefined && code !== codeToday(agent)).map(one => one.agent),
    unnamed: passes.filter(({ code }) => code === undefined).map(one => one.agent),
  };
}

/**
 * Write `fail` for the checks of one probe file, before its first test. A run that stops before its end then leaves no
 * pass of an older run.
 */
export function startProof(
  claims: readonly AgentClaim[], env: NodeJS.ProcessEnv = process.env, path: string = RESULTS_FILE,
  src: string = ARCHIVE_SRC,
): void {
  recordProof(claims, { type: 'suite', name: '' }, env, path, src);
}

/**
 * Write what the tests of one probe file showed. The checks of this file replace their old values in the entry of the
 * same agent, version, day, version of our package and reader code. Any other entry of the agent goes. It throws, and
 * writes nothing, for a claim that marks a check not applicable for an agent whose row can have an entry or a hook.
 */
export function recordProof(
  claims: readonly AgentClaim[], file: TaskLike, env: NodeJS.ProcessEnv = process.env, path: string = RESULTS_FILE,
  src: string = ARCHIVE_SRC,
): void {
  if (env['ARCHIVE_PROOF_WRITE'] !== '1') return;
  const wrong = claims.find(claim => ENTRY_CHECKS.some(name => claim.checks[name] === NOT_APPLICABLE)
    && !canGetNeither(AGENT_TABLE.find(row => row.key === claim.agent)));
  if (wrong !== undefined) {
    throw new Error(`${wrong.agent} can not mark a check as not applicable: its row can have an entry or a hook`);
  }
  const passed = outcomes(file.tasks ?? [], '', new Map());
  const broken = failed(file);
  const date = new Date().toISOString().slice(0, 10);
  const archive = archiveVersion();
  let entries = readResults(path);
  for (const claim of claims) {
    const { agent, version, signedIn } = claim;
    const code = codeOfRun(agent, src);
    const same = entries.find(entry => entry.agent === agent && entry.version === version && entry.date === date
      && entry.archive === archive && entry.code === code);
    const checks: Checks = {
      form: 'fail', typed: 'fail', change: 'fail', wake: 'fail', wayOut: 'fail', ...same?.checks,
      ...verdicts(claim, passed, broken),
    };
    const next: ProofEntry = { agent, version, date, archive, signedIn, checks, code };
    entries = [...entries.filter(entry => entry.agent !== agent), next];
  }
  const sorted = entries.toSorted((a, b) => SOURCE_KEYS.indexOf(a.agent) - SOURCE_KEYS.indexOf(b.agent));
  writeFileSync(path, `${JSON.stringify(parseResults(JSON.stringify(sorted)), null, 2)}\n`);
}
