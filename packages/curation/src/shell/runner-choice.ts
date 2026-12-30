import { isManagedProject } from '@internal/archive';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { INSTALL_RECORD_NAME } from '../core/install.js';
import { RUNNER_RECORD_NAME, parseRunnerRecord } from '../core/runner-record.js';
import type { FixedRunnerRecord, RunnerAgent, RunnerRecord } from '../core/runner-record.js';
import type { ArchivePort } from './ports.js';

// The one place that says which runner a project has. The record of Claude Code and the second record are read
// together, so that the worker, the commands and `init` can not differ.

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
