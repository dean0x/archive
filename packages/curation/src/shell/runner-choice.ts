import { isManagedProject } from '@internal/archive';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { INSTALL_RECORD_NAME, encodeInstallRecord } from '../core/install.js';
import type { InstallRecord } from '../core/install.js';
import type { CuratorStatus } from '../core/report.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord, parseRunnerRecord } from '../core/runner-record.js';
import type { FixedRunnerRecord, RunnerAgent, RunnerRecord } from '../core/runner-record.js';
import { runnerOf } from '../core/runners.js';
import type { Runner } from '../core/runners.js';
import type { ArchivePort } from './ports.js';

// The one place that says which runner a project has, and that changes it. The record of Claude Code and the second
// record are read together, so that the worker, the commands and `init` can not differ. A caller changes them only
// inside a writer transaction of the store, so that two changes can not cross.

export type RunnerState =
  /** One runner is set. `record` is the second record, for a runner that is not Claude Code. */
  | { readonly kind: 'fixed'; readonly agent: RunnerAgent; readonly record?: FixedRunnerRecord }
  /** No runner yet: the worker may choose one of these names, in this order. */
  | { readonly kind: 'open'; readonly names: readonly RunnerAgent[] }
  | { readonly kind: 'none' };

export type ReadArchive = Pick<ArchivePort, 'readAnchorSibling'>;

const NONE: RunnerState = Object.freeze({ kind: 'none' });

function secondRecord(p: ProjectRef, archive: ReadArchive): Result<RunnerRecord | undefined> {
  const read = archive.readAnchorSibling(p, RUNNER_RECORD_NAME);
  if (read.ok) return parseRunnerRecord(read.value);
  return read.error.code === 'NOT_FOUND' ? ok(undefined) : err(read.error.code);
}

/**
 * The runner of the project. A second record with a fixed runner decides. Else the record of Claude Code decides, also a
 * damaged one: its check then refuses the start. A second record that is damaged or refused gives its error, never
 * another runner. A `managed` project uses only Claude Code.
 */
export function readRunnerState(p: ProjectRef, archive: ReadArchive, managed = isManagedProject(p)): Result<RunnerState> {
  const second = secondRecord(p, archive);
  if (!second.ok) return second;
  const record = second.value;
  if (record?.kind === 'fixed') return ok(managed ? NONE : { kind: 'fixed', agent: record.agent, record });
  const claude = archive.readAnchorSibling(p, INSTALL_RECORD_NAME);
  if (claude.ok || claude.error.code !== 'NOT_FOUND') return ok({ kind: 'fixed', agent: 'claude-code' });
  const names = record?.names.filter(name => !managed || name === 'claude-code') ?? [];
  return ok(names.length === 0 ? NONE : { kind: 'open', names });
}

/** The rows of the stored names, in their order. A name with no row is left out. */
export const rowsOf = (names: readonly RunnerAgent[], table: readonly Runner[] | undefined): readonly Runner[] =>
  names.flatMap(name => runnerOf(name, table) ?? []);

/**
 * What `status` shows about the runner. It reads the two records and starts no program. `waitCode` is the kept reason
 * of the last try, which is shown only with a fixed runner.
 */
export function curatorStatus(
  p: ProjectRef, archive: ReadArchive, waitCode: string | null, table?: readonly Runner[],
): CuratorStatus {
  const managed = isManagedProject(p);
  const state = readRunnerState(p, archive, managed);
  if (!state.ok) return { state: 'unreadable', code: state.error.code };
  const mark = managed ? { managed } : {};
  switch (state.value.kind) {
    case 'none': return { state: 'none', ...mark };
    case 'open': return {
      state: 'open',
      runners: rowsOf(state.value.names, table).map(({ agent, title, company }) => ({ agent, title, company })),
      ...mark,
    };
    case 'fixed': {
      const { agent, record } = state.value;
      const row = runnerOf(agent, table);
      return {
        state: 'fixed', agent, title: row?.title ?? null, company: row?.company ?? null,
        provider: record?.provider ?? null, waitCode, ...mark,
      };
    }
    default: {
      const exhaustive: never = state.value;
      return exhaustive;
    }
  }
}

// ---- the change of the records ----

export type WriteArchive = Pick<ArchivePort, 'readAnchorSibling' | 'removeAnchorSibling' | 'writeAnchorSibling'>;

/** What the records hold after a change: one record with these bytes, and the other one absent when it is named. */
export interface RecordChange {
  /** The runner after the change. Absent: no runner is set. */
  readonly agent?: RunnerAgent;
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly remove?: string;
}

/** The change to the open choice. */
export const openChange = (names: readonly RunnerAgent[]): RecordChange =>
  ({ name: RUNNER_RECORD_NAME, bytes: encodeRunnerRecord({ kind: 'open', names }) });

/**
 * The change to the fixed runner of `agent` with its program. The record of the new runner is written first and the
 * other record goes after it. So a stop between the two leaves the old runner or the new one, and never a third.
 */
export function programChange(agent: RunnerAgent, program: InstallRecord, provider?: string): RecordChange {
  if (agent === 'claude-code') {
    return { agent, name: INSTALL_RECORD_NAME, bytes: encodeInstallRecord(program), remove: RUNNER_RECORD_NAME };
  }
  const record: FixedRunnerRecord = { kind: 'fixed', agent, ...program, ...(provider === undefined ? {} : { provider }) };
  return { agent, name: RUNNER_RECORD_NAME, bytes: encodeRunnerRecord(record), remove: INSTALL_RECORD_NAME };
}

function holds(p: ProjectRef, archive: ReadArchive, name: string, bytes: Uint8Array): boolean {
  const read = archive.readAnchorSibling(p, name);
  return read.ok && Buffer.from(read.value).equals(Buffer.from(bytes));
}

/** A record that is refused is there too. */
function there(p: ProjectRef, archive: ReadArchive, name: string): boolean {
  const read = archive.readAnchorSibling(p, name);
  return read.ok || read.error.code !== 'NOT_FOUND';
}

/** True when the records already are what the change gives. */
export function isApplied(p: ProjectRef, archive: ReadArchive, { name, bytes, remove }: RecordChange): boolean {
  return holds(p, archive, name, bytes) && (remove === undefined || !there(p, archive, remove));
}

/** Write only what differs, in the order of the change. The caller holds a writer transaction of the store. */
export function applyChange(p: ProjectRef, archive: WriteArchive, { name, bytes, remove }: RecordChange): Result<void> {
  if (!holds(p, archive, name, bytes)) {
    const written = archive.writeAnchorSibling(p, name, bytes);
    if (!written.ok) return written;
  }
  return remove === undefined || !there(p, archive, remove) ? ok(undefined) : archive.removeAnchorSibling(p, remove);
}
