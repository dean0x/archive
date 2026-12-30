import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { RECORD_VERSION, hasExactKeys, parseRecordValues, recordedExecutable } from './install.js';
import type { InstallRecord, RecordValues } from './install.js';
import { parseCuratorModel } from './model.js';

// The second record of a runner, next to the record of Claude Code. It names a runner that is not Claude Code, or the
// runners from which the worker may choose one. The hook path reads the file, so this module stays small: it imports no
// part of the runner table, which holds the instructions and the output readers.

/** The record: a sibling of the git anchor. */
export const RUNNER_RECORD_NAME = `${NAMES.anchorPrefix}curation-runner`;

export const RUNNER_AGENTS = ['claude-code', 'codex', 'pi'] as const;
export type RunnerAgent = (typeof RUNNER_AGENTS)[number];

/** One runner that is not Claude Code, with its program. */
export interface FixedRunnerRecord extends InstallRecord {
  readonly kind: 'fixed';
  readonly agent: Exclude<RunnerAgent, 'claude-code'>;
  /** The provider of the model, for a program that asks for one. */
  readonly provider?: string;
}

/** No runner yet: the names from which the worker may choose, in the order of the choice. */
export interface OpenRunnerRecord {
  readonly kind: 'open';
  readonly names: readonly RunnerAgent[];
}

export type RunnerRecord = FixedRunnerRecord | OpenRunnerRecord;

export function encodeRunnerRecord(record: RunnerRecord): Uint8Array {
  const values = record.kind === 'open'
    ? { v: RECORD_VERSION, names: record.names }
    : {
      v: RECORD_VERSION, agent: record.agent, path: record.path, dev: record.dev, ino: record.ino,
      launcher: record.launcher, provider: record.provider,
    };
  return new TextEncoder().encode(JSON.stringify(values));
}

const isAgent = (value: unknown): value is RunnerAgent => RUNNER_AGENTS.some(agent => agent === value);

function openRecord(values: RecordValues): OpenRunnerRecord | undefined {
  const { v, names } = values;
  if (!hasExactKeys(values, ['v', 'names']) || v !== RECORD_VERSION) return undefined;
  if (!Array.isArray(names) || names.length < 1 || names.length > RUNNER_AGENTS.length) return undefined;
  const listed: readonly unknown[] = names;
  return listed.every(isAgent) && new Set(listed).size === listed.length ? { kind: 'open', names: listed } : undefined;
}

function fixedRecord(values: RecordValues): FixedRunnerRecord | undefined {
  const { v, agent, provider } = values;
  const optional = ['launcher', 'provider'].filter(key => Object.hasOwn(values, key));
  if (!hasExactKeys(values, ['v', 'agent', 'path', 'dev', 'ino', ...optional]) || v !== RECORD_VERSION) return undefined;
  if (!isAgent(agent) || agent === 'claude-code') return undefined;
  const executable = recordedExecutable(values);
  if (executable === undefined) return undefined;
  if (provider === undefined) return { kind: 'fixed', agent, ...executable };
  // A provider has the form of a model id, so it is never read as a flag.
  const named = parseCuratorModel(provider);
  return named.ok ? { kind: 'fixed', agent, ...executable, provider: named.value } : undefined;
}

export function parseRunnerRecord(bytes: Uint8Array): Result<RunnerRecord> {
  const parsed = parseRecordValues(bytes);
  if (!parsed.ok) return parsed;
  const values = parsed.value;
  const record = Object.hasOwn(values, 'names') ? openRecord(values) : fixedRecord(values);
  return record === undefined ? err('UNTRUSTED_FILE') : ok(record);
}
