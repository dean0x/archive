import { err, ok } from '@internal/contract';
import { curationErr, refused } from './errors.js';
import type { ShellResult } from './errors.js';

// `claude -p --output-format json` prints one JSON object. The model text is its `result` field. A call with a fixed
// answer form also has the answer as an object in `structured_output`. A failure shows as an error flag, an error
// subtype, a refusal stop reason or a failing exit, and its words name the cause. The words are read only on a failure
// path, so a lesson that mentions a limit or a login is never mistaken for one.
const SIGNED_OUT = /invalid api key|please run \/login|not (?:logged|signed) in|authentication_error|oauth token has expired/iu;
const USAGE_LIMIT = /usage limit|hit your limit|limit reached|rate[ _]limit|too many requests/iu;
const MAX_TURNS_SUBTYPE = 'error_max_turns';
/** The model did not give an answer in the fixed form, after the corrections that `claude` asked for. */
const FORM_RETRIES_SUBTYPE = 'error_max_structured_output_retries';
const REFUSAL_STOP = 'refusal';

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseObject(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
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

const noAnswerText = (): ShellResult<never> => refused('CURATION_SCHEMA', 'answer-envelope');

/**
 * The answer of a good call as one text, so the strict check is the same for both ways: the object of the fixed form
 * when there is one, else the model text. An object that cannot be written back is no answer.
 */
function answerOf({ structured_output: form, result }: Readonly<Record<string, unknown>>): ShellResult<string> {
  if (!isObject(form)) return typeof result === 'string' ? ok(result) : noAnswerText();
  try {
    return ok(JSON.stringify(form));
  } catch {
    return noAnswerText();
  }
}

function resultOf(body: Readonly<Record<string, unknown>> | undefined, stdout: string, exitCode: number | null): ShellResult<string> {
  if (body === undefined) return exitCode === 0 ? noAnswerText() : failureOf(stdout);
  const { subtype, stop_reason: stopReason, is_error: isError, result } = body;
  if (stopReason === REFUSAL_STOP) return curationErr('CURATION_REFUSED');
  if (subtype === MAX_TURNS_SUBTYPE) return curationErr('CURATION_MAX_TURNS');
  if (subtype === FORM_RETRIES_SUBTYPE) return refused('CURATION_SCHEMA', 'answer-retries');
  const failed = isError === true || exitCode !== 0 || (typeof subtype === 'string' && subtype.startsWith('error'));
  return failed ? failureOf(typeof result === 'string' ? result : '') : answerOf(body);
}

export interface TokenUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
}

export const UNKNOWN_USAGE: TokenUsage = Object.freeze({ inputTokens: null, outputTokens: null });

export function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0x7fffffff;
}

function totalInputTokens(usage: Readonly<Record<string, unknown>>): number | null {
  const { input_tokens: input, cache_creation_input_tokens: created = 0, cache_read_input_tokens: read = 0 } = usage;
  if (!isTokenCount(input) || !isTokenCount(created) || !isTokenCount(read)) return null;
  const total = input + created + read;
  return isTokenCount(total) ? total : null;
}

/** What the output of one model call gives: the answer text or why there is none, and the token counts. */
export interface RunOutput {
  readonly usage: TokenUsage;
  readonly result: ShellResult<string>;
}

/**
 * Read the answer text or a fixed error code. A null exit code means a signal stopped the child.
 * A failure holds no raw stdout. The envelope can report usage even when the model call fails.
 */
export function readEnvelope(stdout: string, exitCode: number | null): RunOutput {
  const body = parseObject(stdout);
  const usage = body?.usage;
  if (!isObject(usage)) return { usage: UNKNOWN_USAGE, result: resultOf(body, stdout, exitCode) };
  const output = usage.output_tokens;
  return {
    usage: { inputTokens: totalInputTokens(usage), outputTokens: isTokenCount(output) ? output : null },
    result: resultOf(body, stdout, exitCode),
  };
}
