import { CLI_COMMAND_NAME, ERROR_CODES, NAMES, ok, parseJson } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result } from '@internal/contract';
import { isTokenCount } from '../core/envelope.js';
import type { TokenUsage } from '../core/envelope.js';
import { CURATION_ERROR_CODES } from '../core/errors.js';
import type { CurationErrorCode } from '../core/errors.js';
import { readGuarded } from './guarded-file.js';
import type { FileGuard } from './guarded-file.js';

export const ERROR_LOG_CAP = 256 * 1024;
export const LOG_CODES: ReadonlySet<unknown> = new Set<unknown>([...ERROR_CODES, ...CURATION_ERROR_CODES]);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const MIN_CALL_CHARS = '{"at":"0000-01-01T00:00:00.000Z","inputTokens":0,"outputTokens":0,"code":"ok"}'.length;

export type CallCode = 'ok' | ErrorCode | CurationErrorCode;

export interface CallLine extends TokenUsage {
  readonly at: string;
  readonly code: CallCode;
}

function isCallCode(value: unknown): value is CallCode {
  return value === 'ok' || LOG_CODES.has(value);
}

function isCallTime(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function callLine(value: unknown): CallLine | undefined {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 4) return undefined;
  const { at, inputTokens, outputTokens, code } = value as Record<string, unknown>;
  if (!isCallTime(at) || !isCallCode(code)) return undefined;
  if ((inputTokens !== null && !isTokenCount(inputTokens)) || (outputTokens !== null && !isTokenCount(outputTokens))) return undefined;
  return { at, inputTokens, outputTokens, code };
}

/** Read complete lines only. The hook reads the last result without the store or the log writer. */
export function scanCalls(p: ProjectRef, guard: FileGuard, visit?: (call: CallLine) => void): Result<CallCode> {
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
  return ok(latest?.code ?? 'ok');
}

/** Only a known failure code goes into the notice. Doctor reports a log read failure separately. */
export function curatorNotice(p: ProjectRef, guard: FileGuard): string | undefined {
  const code = scanCalls(p, guard);
  if (!code.ok || code.value === 'ok') return undefined;
  return `The last curator call failed: ${code.value}. Run ${CLI_COMMAND_NAME} doctor.`;
}
