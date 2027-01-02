import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result } from '@internal/contract';
import type { DailyUsage } from '../core/daily-budget.js';
import { toContractResult } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { INSTALL_RECORD_NAME, versionAtLeast } from '../core/install.js';
import type { AnswerForm } from '../core/install.js';
import type { CuratorStatus } from '../core/report.js';
import { runnerOf } from '../core/runners.js';
import type { Runner } from '../core/runners.js';
import { readCuratorCalls } from './errlog.js';
import type { CallSummary } from './errlog.js';
import type { ConflictReason } from '../core/promote.js';
import { dailyUsageFault, readDailyUsage } from './daily-budget.js';
import { STORE_DIR, STORE_FILE, recoveryCommand, withTx } from './db.js';
import type { ReadTx, Store, StoreDeadline } from './db.js';
import { MANUAL_DISABLE, checkDevflow } from './devflow-switch.js';
import type { Refusal, SwitchEnv } from './devflow-switch.js';
import { GIT_TIMEOUT_MS } from './git.js';
import { validateRunner } from './install.js';
import type { EnvMap } from './install.js';
import { readLegacyLedger } from './legacy-ledger.js';
import type { ArchivePort } from './ports.js';
import { diagnosePromotions } from './promote.js';
import { withStore } from './purge.js';
import { strayEntries } from './purge-files.js';
import { callDeadline } from './purge-tx.js';
import { damaged, int } from './rows.js';
import { curatorStatus, readRunnerState } from './runner-choice.js';
import { createVersionRunner } from './spawn.js';
import type { VersionRunner } from './spawn.js';
import { readIdentity, readRunnerWait } from './store.js';

/** The result of one check: `ok`, or the contract code of the failure. */
export type Check = 'ok' | ErrorCode;

export interface DoctorDeps extends SwitchEnv {
  readonly archive: Pick<ArchivePort, 'guardPath' | 'checkClaudeDir' | 'projectFolders' | 'scanSecrets' | 'readAnchorSibling'>;
  /** The environment of the call: the checkout folder and the recursion guard are read from it. */
  readonly env: () => EnvMap;
  readonly cwd?: () => string;
  /** The version probe of Claude Code. Another runner is probed with its row. */
  readonly version: VersionRunner;
  /** The programs that can write lessons. The default is the table of the supported ones. */
  readonly runners?: readonly Runner[] | undefined;
}

export type SwitchState = 'no-devflow' | 'decided' | 'ready' | 'refused' | 'unavailable';

/**
 * What doctor reports. Every field is a number, a flag, a fixed word, a contract error code or a version number,
 * `runner` also names its program, and `lastAnswer` is made of fixed plain words only. `answerForm` says how this `claude` version gives its answer:
 * `structured` in a fixed JSON form, `text` as model text, or null when the version is not known. The report holds no
 * path of the machine, no item text, no answer text and no error message, so the cli can print it as JSON.
 * `dailyUsageFault` is fixed words that name the file in the store that gives no usage.
 */
export interface DoctorReport extends CallSummary {
  readonly setup: Check | 'CURATION_STORE_MISSING' | 'CURATION_VERSION' | 'CURATION_LEDGER_UNREADABLE';
  readonly callLogCheck: Check;
  readonly dailyUsage: DailyUsage | null;
  readonly dailyUsageFault: string | null;
  /** `NO_ANCHOR`: the project has no git anchor. Curation stays inactive there: install, the hooks and the worker do nothing. */
  readonly anchor: 'present' | 'NO_ANCHOR';
  readonly guards: Readonly<Record<'project' | 'curationFolder' | 'database' | 'journal' | 'claudeFolder', Check>>;
  readonly store: {
    readonly state: 'absent' | 'open' | 'refused' | 'recovery-needed';
    readonly check: Check;
    readonly upgradeNote?: string;
    readonly recoveryNote?: string;
  };
  readonly identity: { readonly enabled: boolean; readonly generation: number; readonly revision: number } | null;
  readonly pending: { readonly forgetRows: number; readonly purgeDebt: boolean };
  readonly parkedBatches: number;
  /** Entries of the curation folder that curation did not write. A purge keeps them and fails. */
  readonly strayFiles: number;
  /** True when the recursion guard variable is set in this process: every curation hook then does nothing. */
  readonly strayRecursionGuard: boolean;
  readonly executable: { readonly check: Check; readonly version: string | null; readonly versionCheck: Check | 'skipped' };
  readonly answerForm: AnswerForm | null;
  /** The state of the runner, as `status` shows it. */
  readonly runner: CuratorStatus;
  readonly devflowSwitch: {
    readonly state: SwitchState;
    readonly refusal: Refusal | null;
    /** The command that turns devflow curation off by hand. It is set when a guard of the switch refuses. */
    readonly manual: typeof MANUAL_DISABLE | null;
    readonly undoRows: number;
  };
  readonly promotions: {
    readonly check: Check;
    readonly unfinished: number;
    readonly conflicts: Readonly<Record<ConflictReason, number>>;
  };
}

const NO_CONFLICTS: Readonly<Record<ConflictReason, number>> = Object.freeze({
  stale: 0, content: 0, missing: 0, identity: 0, foreign: 0,
});

const checkOf = (result: ShellResult<unknown>): Check => {
  const contract = toContractResult(result);
  return contract.ok ? 'ok' : contract.error.code;
};

interface StoreFacts {
  readonly upgradePending: boolean;
  readonly identity: NonNullable<DoctorReport['identity']>;
  readonly forgetRows: number;
  readonly purgeDebt: boolean;
  readonly parkedBatches: number;
  readonly undoRows: number;
  /** The kept reason of the last try of the runner. */
  readonly runnerWait: string | null;
  readonly promotions: DoctorReport['promotions'];
  readonly dailyUsage: DailyUsage | null;
  readonly dailyUsageFault: string | null;
}

type CountedTable = 'pending_purges' | 'parked_batches' | 'devflow_undo';

function countRows(tx: ReadTx, table: CountedTable): number | undefined {
  return int(tx.get(`SELECT count(*) AS n FROM ${table}`) ?? {}, 'n');
}

function readFacts(store: Store, p: ProjectRef, deps: DoctorDeps, deadline: StoreDeadline): ShellResult<StoreFacts> {
  const counted = withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const forgetRows = countRows(tx, 'pending_purges');
    const parkedBatches = countRows(tx, 'parked_batches');
    const undoRows = countRows(tx, 'devflow_undo');
    if (forgetRows === undefined || parkedBatches === undefined || undoRows === undefined) return damaged();
    const { enabled, generation, revision, purgeDebt } = identity.value;
    const usage = readDailyUsage(store, tx, deps.now());
    return ok({ upgradePending: store.version === 1, identity: { enabled, generation, revision }, forgetRows, purgeDebt, parkedBatches, undoRows,
      runnerWait: readRunnerWait(tx), dailyUsage: usage.ok ? usage.value : null, dailyUsageFault: usage.ok ? null : dailyUsageFault(store) });
  });
  if (!counted.ok) return counted;
  // A promotion check that fails does not hide the rest of the report.
  const diagnosed = diagnosePromotions(store, p, deps, deadline);
  const promotions = diagnosed.ok
    ? { check: 'ok' as const, unfinished: diagnosed.value.unfinished, conflicts: diagnosed.value.conflicts }
    : { check: checkOf(diagnosed), unfinished: 0, conflicts: NO_CONFLICTS };
  return ok({ ...counted.value, promotions });
}

function switchOf(p: ProjectRef, startDir: string, deps: DoctorDeps, undoRows: number): DoctorReport['devflowSwitch'] {
  const checked = checkDevflow(p, startDir, deps);
  if (!checked.ok) return { state: 'unavailable', refusal: null, manual: MANUAL_DISABLE, undoRows };
  const { value } = checked;
  switch (value.kind) {
    case 'ready': return { state: 'ready', refusal: null, manual: null, undoRows };
    case 'unchanged': return { state: value.reason, refusal: null, manual: null, undoRows };
    case 'refused': return { state: 'refused', refusal: value.reason, manual: value.manual, undoRows };
    default: {
      const exhaustive: never = value;
      return exhaustive;
    }
  }
}

/** The program of the fixed runner: its check, and its row when this version has one. */
interface RunnerProgram {
  readonly executable: DoctorReport['executable'];
  readonly row: Runner | undefined;
}

const unchecked = (check: Check): RunnerProgram =>
  ({ executable: { check, version: null, versionCheck: 'skipped' }, row: undefined });

/** The record and the version of the fixed runner. It asks no sign-in, and a runner with no row starts nothing. */
function executableOf(p: ProjectRef, deps: DoctorDeps): RunnerProgram {
  const state = readRunnerState(p, deps.archive);
  if (!state.ok) return unchecked(state.error.code);
  if (state.value.kind !== 'fixed') return unchecked('NOT_FOUND');
  const { agent } = state.value;
  const trusted = validateRunner(p, agent, deps);
  if (!trusted.ok) return unchecked(trusted.error.code);
  const row = runnerOf(agent, deps.runners);
  if (row === undefined) return unchecked('ok');
  const probe = agent === 'claude-code'
    ? deps.version
    : createVersionRunner({ archive: deps.archive, env: deps.env, runner: row, trusted: () => trusted });
  const probed = probe(p);
  if (!probed.ok) return { executable: { check: 'ok', version: null, versionCheck: probed.error.code }, row };
  const version = row.versionOf(probed.value);
  const executable: DoctorReport['executable'] = version === undefined
    ? { check: 'ok', version: null, versionCheck: 'BAD_INPUT' }
    : { check: 'ok', version, versionCheck: 'ok' };
  return { executable, row };
}

function setupOf(
  store: ShellResult<StoreFacts>, { executable, row }: RunnerProgram, runner: CuratorStatus, ledgerReadable: () => boolean,
): DoctorReport['setup'] {
  if (!store.ok) return store.error.code === 'NOT_FOUND' ? 'CURATION_STORE_MISSING' : checkOf(store);
  const ledger = (): DoctorReport['setup'] => (ledgerReadable() ? 'ok' : 'CURATION_LEDGER_UNREADABLE');
  // A stand-alone project whose choice is open has no program to check yet: the worker chooses one later.
  if (runner.state === 'open' && runner.managed !== true) return ledger();
  if (executable.check !== 'ok') return executable.check;
  if (executable.versionCheck !== 'ok' && executable.versionCheck !== 'skipped') return executable.versionCheck;
  const { version } = executable;
  if (row === undefined || version === null || !versionAtLeast(version, row.minVersion)) return 'CURATION_VERSION';
  return ledger();
}

/**
 * The doctor of curation. It reads and reports; it writes no file and no store row, and it writes no hook
 * setting. The call always returns a report: a check that fails is a code in the report. The version probe runs
 * only after the install record and the executable pass the trusted-record check.
 */
export function doctor(p: ProjectRef, deps: DoctorDeps): Result<DoctorReport> {
  const dbPath = join(STORE_DIR, STORE_FILE);
  const guards = {
    project: checkOf(deps.archive.guardPath(p, NAMES.dataDir, 'read')),
    curationFolder: checkOf(deps.archive.guardPath(p, STORE_DIR, 'read')),
    database: checkOf(deps.archive.guardPath(p, dbPath, 'read')),
    journal: checkOf(deps.archive.guardPath(p, `${dbPath}${NAMES.journalSuffix}`, 'read')),
    claudeFolder: checkOf(deps.archive.checkClaudeDir(p.root)),
  } as const;
  const anchor = deps.archive.readAnchorSibling(p, INSTALL_RECORD_NAME);
  const opened = withStore(p, deps, (store, deadline) => readFacts(store, p, deps, deadline), 'read');
  const facts = opened.ok ? opened.value : undefined;
  const command = !opened.ok && opened.error.code === 'CURATION_STORE_JOURNAL'
    ? recoveryCommand(p, { archive: deps.archive, deadline: callDeadline(deps) }) : undefined;
  const refusedState = command !== undefined ? 'recovery-needed' : 'refused';
  const closedState = !opened.ok && opened.error.code === 'NOT_FOUND' ? 'absent' : refusedState;
  const stray = strayEntries(p, deps.archive);
  const program = executableOf(p, deps);
  const { executable, row } = program;
  const noAnchor = !anchor.ok && anchor.error.code === 'NO_ANCHOR';
  const calls = readCuratorCalls(p, deps.archive);
  const env = deps.env();
  const startDir = env[NAMES.claudeProjectDirEnv] ?? deps.cwd?.() ?? p.root;
  const ledgerReadable = () => readLegacyLedger(p, startDir, { git: deps.git, timeoutMs: GIT_TIMEOUT_MS }).ok;
  const runner = curatorStatus(p, deps.archive, facts?.runnerWait ?? null, deps.runners);
  return ok(Object.freeze({
    setup: noAnchor ? 'ok' : setupOf(opened, program, runner, ledgerReadable),
    runner,
    callLogCheck: checkOf(calls),
    dailyUsage: facts?.dailyUsage ?? null,
    dailyUsageFault: facts?.dailyUsageFault ?? null,
    curator: calls.ok ? calls.value.curator : 'ok',
    lastAnswer: calls.ok ? calls.value.lastAnswer : null,
    days: calls.ok ? calls.value.days : [],
    damagedLogLines: calls.ok ? calls.value.damagedLogLines : 0,
    anchor: noAnchor ? 'NO_ANCHOR' : 'present',
    guards: Object.freeze(guards),
    store: {
      state: opened.ok ? 'open' : closedState,
      check: opened.ok || opened.error.code === 'NOT_FOUND' ? 'ok' : checkOf(opened),
      ...(facts?.upgradePending === true ? { upgradeNote: 'The store waits for the format 2 upgrade.' } : {}),
      ...(command === undefined ? {} : { recoveryNote: `Run ${command} to recover the lessons store.` }),
    },
    identity: facts?.identity ?? null,
    pending: { forgetRows: facts?.forgetRows ?? 0, purgeDebt: facts?.purgeDebt ?? false },
    parkedBatches: facts?.parkedBatches ?? 0,
    strayFiles: stray.ok ? stray.value : 0,
    strayRecursionGuard: env[NAMES.internalEnv] !== undefined,
    executable,
    answerForm: row === undefined || executable.version === null ? null : row.formOf(executable.version),
    devflowSwitch: switchOf(p, startDir, deps, facts?.undoRows ?? 0),
    promotions: facts?.promotions ?? { check: 'ok', unfinished: 0, conflicts: NO_CONFLICTS },
  } satisfies DoctorReport));
}
