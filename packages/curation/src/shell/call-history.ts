import { CLI_COMMAND_NAME, ERROR_CODES, NAMES, ok, parseJson } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result } from '@internal/contract';
import { isTokenCount } from '../core/envelope.js';
import type { TokenUsage } from '../core/envelope.js';
import { CURATION_ERROR_CODES } from '../core/errors.js';
import type { CurationErrorCode } from '../core/errors.js';
import { MAX_REASONS, describeRefusals, parseRefusal } from '../core/refusal.js';
import type { Refusal } from '../core/refusal.js';
import { readGuarded } from './guarded-file.js';
import type { FileGuard } from './guarded-file.js';

export const ERROR_LOG_CAP = 256 * 1024;
export const LOG_CODES: ReadonlySet<unknown> = new Set<unknown>([...ERROR_CODES, ...CURATION_ERROR_CODES]);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const MIN_LINE_CHARS = Math.min(
  '{"at":"0000-01-01T00:00:00.000Z","inputTokens":0,"outputTokens":0,"code":"ok"}'.length,
  '{"at":"0000-01-01T00:00:00.000Z","step":"commit","code":"ok"}'.length,
);
const CALL_KEYS: ReadonlySet<string> = new Set(['at', 'inputTokens', 'outputTokens', 'code', 'leftOut', 'reasons']);
const COMMIT_KEYS: ReadonlySet<string> = new Set(['at', 'step', 'code', 'leftOut', 'reasons']);
/** The status notice stays short. Doctor shows every reason. */
const NOTICE_REASONS = 3;

export type CallCode = 'ok' | ErrorCode | CurationErrorCode;

export interface CallLine extends TokenUsage {
  readonly at: string;
  readonly code: CallCode;
  /** How many notes of the answer were left out. Absent when none was. */
  readonly leftOut?: number;
  /** Why the answer or its notes were refused, in fixed names. Absent when there is no reason. */
  readonly reasons?: readonly Refusal[];
}

/**
 * A second line of a call: the notes that the commit left out of its answer. Its code is `ok`, or why the commit saved
 * no note. It is not a call.
 */
export interface CommitLine extends Pick<CallLine, 'at' | 'code' | 'leftOut' | 'reasons'> {
  readonly step: 'commit';
}

function isCallCode(value: unknown): value is CallCode {
  return value === 'ok' || LOG_CODES.has(value);
}

function isCallTime(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

/** The optional keys of a line. A count or a reason that is unknown or damaged is dropped, and the call still counts. */
function lossOf(leftOut: unknown, reasons: unknown): Pick<CallLine, 'leftOut' | 'reasons'> {
  const known = Array.isArray(reasons) ? reasons.slice(0, MAX_REASONS).flatMap((reason: unknown) => parseRefusal(reason) ?? []) : [];
  return { ...(isTokenCount(leftOut) && leftOut > 0 ? { leftOut } : {}), ...(known.length > 0 ? { reasons: known } : {}) };
}

function hasOnly(value: unknown, keys: ReadonlySet<string>): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.keys(value).every(key => keys.has(key));
}

export function callLine(value: unknown): CallLine | undefined {
  if (!hasOnly(value, CALL_KEYS)) return undefined;
  const { at, inputTokens, outputTokens, code, leftOut, reasons } = value;
  if (!isCallTime(at) || !isCallCode(code)) return undefined;
  if ((inputTokens !== null && !isTokenCount(inputTokens)) || (outputTokens !== null && !isTokenCount(outputTokens))) return undefined;
  return { at, inputTokens, outputTokens, code, ...lossOf(leftOut, reasons) };
}

export function commitLine(value: unknown): CommitLine | undefined {
  if (!hasOnly(value, COMMIT_KEYS)) return undefined;
  const { at, step, code, leftOut, reasons } = value;
  if (!isCallTime(at) || step !== 'commit' || !isCallCode(code)) return undefined;
  return { at, step, code, ...lossOf(leftOut, reasons) };
}

/** The call with what the commit of its answer left out too. A commit that saved no note gives the call its code. */
function withCommit(call: CallLine, commit: CommitLine): CallLine {
  const code = commit.code === 'ok' ? call.code : commit.code;
  const leftOut = (call.leftOut ?? 0) + (commit.leftOut ?? 0);
  const reasons = [...call.reasons ?? [], ...commit.reasons ?? []].slice(0, MAX_REASONS);
  return { ...call, code, ...(leftOut > 0 ? { leftOut } : {}), ...(reasons.length > 0 ? { reasons } : {}) };
}

/** The two files of the call log, the older one first. */
const CALL_LOGS: readonly string[] = [`${NAMES.curatorCallLog}.1`, NAMES.curatorCallLog];

/** What a reader learns about each line, in the order in which the lines were written. */
export interface LineWatch {
  /** The time of a good line: a call or a commit. */
  readonly good?: (at: string) => void;
  /** A damaged line, with the time of the last change of its file. */
  readonly damaged?: (changedMs: number) => void;
}

/** The first file of the call log that cannot be read or is not trusted. */
export function unreadableCallLog(p: ProjectRef, guard: FileGuard): string | undefined {
  return CALL_LOGS.find(name => !readGuarded(p, name, ERROR_LOG_CAP, guard).ok);
}

/**
 * Read both files of the log. It gives the latest call, with its commit line. `visit` gets each call once. A damaged
 * line gives no call and never refuses the log.
 */
export function scanCalls(
  p: ProjectRef, guard: FileGuard, visit?: (call: CallLine) => void, watch: LineWatch = {},
): Result<CallLine | undefined> {
  let latest: CallLine | undefined;
  /** The call that a commit line belongs to: the last one before it, across both files. */
  let last: CallLine | undefined;
  for (const name of CALL_LOGS) {
    const read = readGuarded(p, name, ERROR_LOG_CAP, guard);
    if (!read.ok) return read;
    if (read.value === undefined) continue;
    const changedMs = Number(read.value.stat.mtimeMs);
    const lines = read.value.bytes.toString('utf8').split('\n');
    // The part after the last newline is empty, or a line that was cut.
    for (const [index, line] of lines.entries()) {
      if (index === lines.length - 1) {
        if (line !== '') watch.damaged?.(changedMs);
        continue;
      }
      const parsed = line.length >= MIN_LINE_CHARS ? parseJson(line) : undefined;
      const record = parsed?.ok ? callLine(parsed.value) : undefined;
      if (record !== undefined) {
        watch.good?.(record.at);
        if (latest === undefined || latest.at <= record.at) latest = record;
        last = record;
        visit?.(record);
        continue;
      }
      const commit = parsed?.ok ? commitLine(parsed.value) : undefined;
      if (commit === undefined) {
        watch.damaged?.(changedMs);
        continue;
      }
      watch.good?.(commit.at);
      if (last === undefined) continue;
      const merged = withCommit(last, commit);
      if (latest === last) latest = merged;
      last = merged;
    }
  }
  return ok(latest);
}

/**
 * What a call says about its answer, in fixed plain words: why it was refused, or how many notes a good call left out.
 * `undefined` when neither happened.
 */
export function describeAnswer(call: CallLine, most: number = MAX_REASONS): string | undefined {
  const why = describeRefusals(call.reasons ?? []).slice(0, most).join('; ');
  if (call.code !== 'ok') return why === '' ? undefined : `refused: ${why}`;
  if (call.leftOut === undefined) return undefined;
  const count = `left out ${call.leftOut} ${call.leftOut === 1 ? 'note' : 'notes'}`;
  return why === '' ? count : `${count}: ${why}`;
}

/** Only a known code and fixed words go into the notice. Doctor reports a log read failure separately. */
export function curatorNotice(p: ProjectRef, guard: FileGuard): string | undefined {
  const latest = scanCalls(p, guard);
  if (!latest.ok || latest.value === undefined) return undefined;
  const { code } = latest.value;
  const answer = describeAnswer(latest.value, NOTICE_REASONS);
  if (code === 'ok') return answer === undefined ? undefined : `The last curator call ${answer}.`;
  const why = answer === undefined ? '' : ` The answer was ${answer}.`;
  return `The last curator call failed: ${code}.${why} Run ${CLI_COMMAND_NAME} doctor.`;
}
