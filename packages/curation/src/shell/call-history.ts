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
const MIN_CALL_CHARS = '{"at":"0000-01-01T00:00:00.000Z","inputTokens":0,"outputTokens":0,"code":"ok"}'.length;
const CALL_KEYS: ReadonlySet<string> = new Set(['at', 'inputTokens', 'outputTokens', 'code', 'leftOut', 'reasons']);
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

export function callLine(value: unknown): CallLine | undefined {
  if (typeof value !== 'object' || value === null || Object.keys(value).some(key => !CALL_KEYS.has(key))) return undefined;
  const { at, inputTokens, outputTokens, code, leftOut, reasons } = value as Record<string, unknown>;
  if (!isCallTime(at) || !isCallCode(code)) return undefined;
  if ((inputTokens !== null && !isTokenCount(inputTokens)) || (outputTokens !== null && !isTokenCount(outputTokens))) return undefined;
  return { at, inputTokens, outputTokens, code, ...lossOf(leftOut, reasons) };
}

/** Read complete lines only. It gives the latest call. */
export function scanCalls(p: ProjectRef, guard: FileGuard, visit?: (call: CallLine) => void): Result<CallLine | undefined> {
  let latest: CallLine | undefined;
  for (const name of [`${NAMES.curatorCallLog}.1`, NAMES.curatorCallLog]) {
    const read = readGuarded(p, name, ERROR_LOG_CAP, guard);
    if (!read.ok) return read;
    if (read.value === undefined) continue;
    const lines = read.value.bytes.toString('utf8').split('\n');
    for (const line of lines.slice(0, -1)) {
      if (line.length < MIN_CALL_CHARS || !line.includes('{') || !line.includes('}')) continue;
      const parsed = parseJson(line);
      const record = parsed.ok ? callLine(parsed.value) : undefined;
      if (record === undefined) continue;
      if (latest === undefined || latest.at <= record.at) latest = record;
      visit?.(record);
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
