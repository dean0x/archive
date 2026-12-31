import { err, ok } from '@internal/contract';
import { curationErr, refused } from './errors.js';
import type { ShellResult } from './errors.js';
import { withoutOptionalNulls } from './reply-schema.js';

// The readers of the output of each model program. They share the words of a failure and the token counts.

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

const toolAnswer = (): ShellResult<never> => refused('CURATION_SCHEMA', 'answer-tool');
const textOf = (value: unknown): string => typeof value === 'string' ? value : '';

// ---- Codex ----

// `codex exec --json` prints one JSON object on each line. The answer is the last agent message of the one turn.

/** The items that are no tool at work. Each other item, also one of an unknown kind, is one. */
const CODEX_ITEMS: ReadonlySet<unknown> = new Set(['agent_message', 'reasoning', 'error']);

function codexTool(event: Readonly<Record<string, unknown>> | undefined): boolean {
  if (event === undefined || !('item' in event)) return false;
  return !(isObject(event.item) && CODEX_ITEMS.has(event.item.type));
}

export function isCodexToolLine(line: string): boolean {
  return codexTool(parseObject(line));
}

/** The counts of the one completed turn. Its input holds the cached tokens, its output the reasoning tokens. */
function codexUsage(turns: readonly Readonly<Record<string, unknown>>[]): TokenUsage {
  const usage = turns.length === 1 ? turns[0]?.usage : undefined;
  if (!isObject(usage)) return UNKNOWN_USAGE;
  const { input_tokens: input, output_tokens: output } = usage;
  return { inputTokens: isTokenCount(input) ? input : null, outputTokens: isTokenCount(output) ? output : null };
}

/** The answer with no null at an optional key. A text that is no JSON stays as it is, for the strict check. */
function withoutNulls(text: string): string {
  try {
    return JSON.stringify(withoutOptionalNulls(JSON.parse(text)));
  } catch {
    return text;
  }
}

/**
 * The words of Codex 0.180.0 for a request that the provider answers with 401, for example after a sign-in expired. They
 * count only at the start of the words of a turn that failed: the text after them comes from the provider.
 */
const CODEX_REFUSED_SIGN_IN = /^unexpected status 401 Unauthorized:/u;

export function readCodexOutput(stdout: string, exitCode: number | null): RunOutput {
  const lines = stdout.split('\n').map(line => ({ line, event: parseObject(line) }));
  const events = lines.flatMap(({ event }) => event === undefined ? [] : [event]);
  const ofType = (type: string) => events.filter(event => event.type === type);
  const turns = ofType('turn.completed');
  const usage = codexUsage(turns);
  if (events.some(codexTool)) return { usage, result: toolAnswer() };

  const failures = ofType('turn.failed');
  if (exitCode !== 0 || failures.length > 0) {
    // The words of the turn that failed name the cause. With none, the error lines and the plain lines do.
    const words = failures.length > 0
      ? failures.map(({ error }) => isObject(error) ? textOf(error.message) : '')
      : [...ofType('error').map(event => textOf(event.message)), ...lines.flatMap(({ line, event }) => event === undefined ? line : [])];
    const refused = failures.length > 0 && words.some(text => CODEX_REFUSED_SIGN_IN.test(text));
    return { usage, result: refused ? curationErr('CURATION_SIGNED_OUT') : failureOf(words.join('\n')) };
  }
  const last = ofType('item.completed').flatMap(({ item }) => isObject(item) && item.type === 'agent_message' ? [item.text] : []).at(-1);
  if (turns.length !== 1 || typeof last !== 'string') return { usage, result: noAnswerText() };
  return { usage, result: ok(withoutNulls(last)) };
}

// ---- Pi ----

// `pi --mode json` prints one JSON event on each line. The answer is the last assistant message that ended. No live
// test ran with the real program.

/** The events of a tool: its run, and the parts of a tool call while the model writes it. */
const PI_TOOL_EVENT = /^(?:tool_execution_|toolcall)/u;
/** The blocks of an assistant message that are no tool at work. Each other block is one. */
const PI_BLOCKS: ReadonlySet<unknown> = new Set(['text', 'thinking']);
/** An event is a few levels deep. A deeper one is not read and counts as a tool. */
const PI_DEPTH = 32;

/** True when a tool call, a tool result or a tool event is anywhere in `value`. A text is never opened. */
function piTool(value: unknown, depth = 0): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (depth >= PI_DEPTH) return true;
  if (isObject(value)) {
    const { type, role, content, toolResults } = value;
    if (typeof type === 'string' && PI_TOOL_EVENT.test(type)) return true;
    if (role === 'toolResult' || (Array.isArray(toolResults) && toolResults.length > 0)) return true;
    if (role === 'assistant' && Array.isArray(content) && !content.every(block => isObject(block) && PI_BLOCKS.has(block.type))) {
      return true;
    }
  }
  return Object.values(value).some(item => piTool(item, depth + 1));
}

export function isPiToolLine(line: string): boolean {
  return piTool(parseObject(line));
}

/** The sum of one count over each answer of the run. A missing or wrong count makes the sum unknown. */
function piTotal(counts: readonly unknown[]): number | null {
  const total = counts.reduce<number>((sum, count) => isTokenCount(count) ? sum + count : Number.NaN, 0);
  return counts.length > 0 && isTokenCount(total) ? total : null;
}

function piUsage(answers: readonly Readonly<Record<string, unknown>>[]): TokenUsage {
  const usages = answers.map(({ usage }) => isObject(usage) ? usage : {});
  return {
    inputTokens: piTotal(usages.flatMap(({ input, cacheRead, cacheWrite }) => [input, cacheRead, cacheWrite])),
    outputTokens: piTotal(usages.map(({ output }) => output)),
  };
}

export function readPiOutput(
  stdout: string, exitCode: number | null, asked: { readonly model: string | undefined; readonly provider: string | undefined },
): RunOutput {
  const lines = stdout.split('\n').map(line => ({ line, event: parseObject(line) }));
  const events = lines.flatMap(({ event }) => event === undefined ? [] : [event]);
  const answers = events.flatMap(({ type, message }) =>
    type === 'message_end' && isObject(message) && message.role === 'assistant' ? [message] : []);
  const usage = piUsage(answers);
  if (events.some(event => piTool(event))) return { usage, result: toolAnswer() };

  const last = answers.at(-1);
  const stop = last?.stopReason;
  // Pi ends a JSON run with exit 0 also when the request failed, so the stop reason of the answer says it too.
  if (exitCode !== 0 || stop === 'error' || stop === 'aborted') {
    const plain = lines.flatMap(({ line, event }) => event === undefined ? [line] : []).join('\n');
    return { usage, result: failureOf(textOf(last?.errorMessage) || plain) };
  }
  if (last === undefined || stop !== 'stop' || !Array.isArray(last.content)) return { usage, result: noAnswerText() };
  const fromAsked = asked.provider !== undefined && asked.model !== undefined &&
    last.provider === asked.provider && last.model === asked.model;
  if (!fromAsked) return { usage, result: refused('CURATION_SCHEMA', 'answer-model') };
  const text = last.content.map(block => isObject(block) && block.type === 'text' ? textOf(block.text) : '').join('');
  return { usage, result: text === '' ? noAnswerText() : ok(text) };
}

// ---- Claude Code ----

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
