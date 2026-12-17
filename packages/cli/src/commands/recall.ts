import { checkActiveProject, searchRecall, showRecall } from '@internal/archive';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { failure, success } from './types.js';
import type { CommandResult } from './types.js';

/** The most arguments that a recall command takes. A query has at most 16 terms, so a larger count is refused early. */
const MAX_ARGS = 64;
const COUNT = /^\d{1,9}$/u;

interface Parsed {
  readonly words: readonly string[];
  readonly options: ReadonlyMap<string, readonly string[]>;
}

/**
 * Split arguments into words and `--name value` options. A word that starts with a dash is an option, except after a
 * lone `--`. An unknown option, a missing value and a repeated option that may not repeat are refused.
 */
function parseArguments(args: readonly string[], allowed: readonly string[], repeatable: readonly string[]): Result<Parsed> {
  const words: string[] = [];
  const options = new Map<string, string[]>();
  let literal = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (literal || arg === '-' || !arg.startsWith('-')) {
      words.push(arg);
    } else if (arg === '--') {
      literal = true;
    } else {
      const value = args[i + 1];
      const seen = options.get(arg);
      if (!allowed.includes(arg) || value === undefined || (seen !== undefined && !repeatable.includes(arg))) return err('BAD_INPUT');
      options.set(arg, [...(seen ?? []), value]);
      i += 1;
    }
  }
  return ok({ words, options });
}

function count(values: readonly string[] | undefined): Result<number | undefined> {
  const [value] = values ?? [];
  if (value === undefined) return ok(undefined);
  return COUNT.test(value) ? ok(Number(value)) : err('BAD_INPUT');
}

function searchInput(args: readonly string[]): Result<unknown> {
  const parsed = parseArguments(args, ['--limit', '--since', '--until', '--kind'], ['--kind']);
  if (!parsed.ok) return parsed;
  const { words, options } = parsed.value;
  const limit = count(options.get('--limit'));
  if (!limit.ok) return limit;
  if (words.length === 0) return err('BAD_INPUT');
  const [since] = options.get('--since') ?? [];
  const [until] = options.get('--until') ?? [];
  const kinds = options.get('--kind');
  return ok({
    query: words.join(' '),
    ...(limit.value === undefined ? {} : { limit: limit.value }),
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    ...(kinds === undefined ? {} : { kinds }),
  });
}

function showInput(args: readonly string[]): Result<unknown> {
  const parsed = parseArguments(args, ['--context'], []);
  if (!parsed.ok) return parsed;
  const { words, options } = parsed.value;
  const context = count(options.get('--context'));
  if (!context.ok) return context;
  const [citation] = words;
  if (citation === undefined || words.length !== 1) return err('BAD_INPUT');
  return ok({ citation, ...(context.value === undefined ? {} : { context: context.value }) });
}

/**
 * `recall search <term>... [--limit N] [--since DATE] [--until DATE] [--kind KIND]...` and
 * `recall show <citation> [--context N]` (contract 11). Both need an active project (all four checks). The output is
 * the text of the shared renderer, and nothing goes to stderr on success. A refusal prints its code and the fixed
 * message of the code, never the input.
 */
export async function runRecallCommand(args: readonly string[], context: { readonly cwd: string }): Promise<CommandResult> {
  const [command, ...rest] = args;
  if (args.length > MAX_ARGS) return failure('INPUT_TOO_LARGE');
  if (command !== 'search' && command !== 'show') return failure('BAD_INPUT');
  const input = command === 'search' ? searchInput(rest) : showInput(rest);
  if (!input.ok) return failure(input.error.code);
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return failure(project.error.code);
  const result = command === 'search'
    ? await searchRecall(project.value, input.value)
    : await showRecall(project.value, input.value);
  return result.ok ? success(...result.value.split('\n')) : failure(result.error.code);
}
