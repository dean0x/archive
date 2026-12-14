import { err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import type { ShellResult } from '../core/errors.js';
import { buildStatus, notInstalled } from '../core/report.js';
import type { StatusReport } from '../core/report.js';
import { deadlineIn, withTx } from './db.js';
import type { Store } from './db.js';
import { archive } from './ports.js';
import type { ArchivePort } from './ports.js';
import { DEFAULT_BUSY_MS, withStore } from './purge.js';
import { noStages, readPendingRows } from './purge-tx.js';
import type { StagePort } from './purge-tx.js';
import { countGoneSources, readBudgets, readIdentity, readNotices, readParked, readStateCounts } from './store.js';

/**
 * The library commands of the curation module. A descriptor has a name, a parse step for the arguments
 * at the boundary and a run function that returns a result with a plain data report. The module registers
 * no route, no registry entry and no hook: the CLI composes these descriptors.
 */
export type CommandName = 'status' | 'show' | 'purge';

/** The archive reads that the commands use. The default is the bound public export. */
export type CommandArchive = Pick<ArchivePort, 'guardPath' | 'resolveCitation'>;

export interface CommandOptions {
  readonly archive?: CommandArchive;
  /** The stage files of a promotion. The default holds none. */
  readonly stages?: StagePort;
  readonly now?: () => number;
  /** The longest busy wait of one store transaction. */
  readonly busyMs?: number;
}

export interface CommandDescriptor<Args, Report> {
  readonly name: CommandName;
  /** Parse the positional arguments. An argument is never echoed in an error. */
  readonly parse: (input: unknown) => ShellResult<Args>;
  readonly run: (p: ProjectRef, args: Args, options?: CommandOptions) => ShellResult<Report>;
}

export type NoArgs = Readonly<Record<never, never>>;

interface CommandDeps {
  readonly archive: CommandArchive;
  readonly stages: StagePort;
  readonly now: () => number;
  readonly busyMs: number;
}

function depsOf(options: CommandOptions = {}): CommandDeps {
  return {
    archive: options.archive ?? archive, stages: options.stages ?? noStages, now: options.now ?? Date.now,
    busyMs: options.busyMs ?? DEFAULT_BUSY_MS,
  };
}

/** The positional arguments of a command: exactly `count` strings. */
function positional(input: unknown, count: number): ShellResult<readonly string[]> {
  if (!Array.isArray(input) || input.length !== count) return err('BAD_INPUT');
  const values: readonly unknown[] = input;
  const args: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') return err('BAD_INPUT');
    args.push(value);
  }
  return ok(args);
}

const parseNoArgs = (input: unknown): ShellResult<NoArgs> => {
  const args = positional(input, 0);
  return args.ok ? ok(Object.freeze({})) : args;
};

function readStatus(store: Store, deps: CommandDeps): ShellResult<StatusReport> {
  return withTx(store, { mode: 'read', deadline: deadlineIn(deps.busyMs) }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const counts = readStateCounts(tx);
    if (!counts.ok) return counts;
    const pending = readPendingRows(tx);
    if (!pending.ok) return pending;
    const goneSources = countGoneSources(tx);
    if (!goneSources.ok) return goneSources;
    const notices = readNotices(tx);
    if (!notices.ok) return notices;
    const parked = readParked(tx);
    if (!parked.ok) return parked;
    const budgets = readBudgets(tx);
    if (!budgets.ok) return budgets;
    return ok(buildStatus({
      identity: identity.value, counts: counts.value, pending: pending.value, goneSources: goneSources.value,
      notices: notices.value, parked: parked.value,
      review: { lastReviewMs: budgets.value.lastReviewMs, due: budgets.value.reviewDue },
    }));
  });
}

/**
 * Report the state of the store: counts by state and type, pending forgets, purge debt, sources gone,
 * promoted-skill notices, parked batches and the review state. The store opens read-only. A project without
 * a store reports as not installed, in the data. The report holds counts, codes and paths and never item text.
 */
export const statusCommand: CommandDescriptor<NoArgs, StatusReport> = Object.freeze({
  name: 'status',
  parse: parseNoArgs,
  run: (p: ProjectRef, _args: NoArgs, options?: CommandOptions): ShellResult<StatusReport> => {
    const deps = depsOf(options);
    const report = withStore(p, deps, store => readStatus(store, deps), 'read');
    return !report.ok && report.error.code === 'NOT_FOUND' ? ok(notInstalled) : report;
  },
});

export const commands = Object.freeze({ status: statusCommand });
