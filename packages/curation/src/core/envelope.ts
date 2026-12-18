import { err, ok } from '@internal/contract';
import { curationErr } from './errors.js';
import type { ShellResult } from './errors.js';

// `claude -p --output-format json` prints one JSON object. The model text is its `result` field. A failure shows as
// an error flag, an error subtype, a refusal stop reason or a failing exit, and its words name the cause. The words
// are read only on a failure path, so a lesson that mentions a limit or a login is never mistaken for one.
const SIGNED_OUT = /invalid api key|please run \/login|not (?:logged|signed) in|authentication_error|oauth token has expired/iu;
const USAGE_LIMIT = /usage limit|hit your limit|limit reached|rate[ _]limit|too many requests/iu;
const MAX_TURNS_SUBTYPE = 'error_max_turns';
const REFUSAL_STOP = 'refusal';

function parseObject(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The code of a failure, read from its words. Words that name no known cause are a plain I/O failure. */
function failureOf(words: string): ShellResult<never> {
  if (SIGNED_OUT.test(words)) return curationErr('CURATION_SIGNED_OUT');
  if (USAGE_LIMIT.test(words)) return curationErr('CURATION_USAGE_LIMIT');
  return err('IO_ERROR');
}

/**
 * The model text inside the stdout of the CLI, or one safe code. An exit code of `null` means the child ended by a
 * signal. The result holds no part of the stdout: the caller never logs or returns it.
 */
export function unwrapEnvelope(stdout: string, exitCode: number | null): ShellResult<string> {
  const body = parseObject(stdout);
  if (body === undefined) return exitCode === 0 ? curationErr('CURATION_SCHEMA') : failureOf(stdout);
  const { subtype, stop_reason: stopReason, is_error: isError, result } = body;
  if (stopReason === REFUSAL_STOP) return curationErr('CURATION_REFUSED');
  if (subtype === MAX_TURNS_SUBTYPE) return curationErr('CURATION_MAX_TURNS');
  const text = typeof result === 'string' ? result : undefined;
  const failed = isError === true || exitCode !== 0 || (typeof subtype === 'string' && subtype.startsWith('error'));
  if (failed) return failureOf(text ?? '');
  return text === undefined ? curationErr('CURATION_SCHEMA') : ok(text);
}
