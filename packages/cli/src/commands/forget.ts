import { checkActiveProject, forgetSessions, matchSessions } from '@internal/archive';
import { ERROR_CODES, err, ok, parseSessionId } from '@internal/contract';
import type { ErrorCode, ForgetParticipant, ProjectRef, Result, SessionId } from '@internal/contract';
import { registry as defaultRegistry } from '../registry.js';
import type { Registration } from '../registry.js';
import { loadRegistrations } from './load.js';
import { counted, failure, success } from './types.js';
import type { CommandResult } from './types.js';

/** The most sessions that one forget takes. It equals the bound of the archive forget, so a list is refused before any participant runs. */
export const MAX_FORGET_IDS = 1_000;
/** The time that each scan of `forget --match` may take: the archive scan and each participant get the same value. */
export const MATCH_BUDGET_MS = 30_000;
/** The most item ids that one participant may report. A participant that reports more is not clean. */
const MAX_HITS = 10_000;
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,127}$/u;
export const SOURCE_NOTICE = 'The source transcript keeps the text until Claude Code deletes it.';
const NOT_CLEAN = 'not clean: the search did not finish';

export interface ForgetContext {
  readonly cwd: string;
  /** The participants of the modules. The default is the registry of this build. */
  readonly registry?: readonly Registration[];
}

const isErrorCode = (value: unknown): value is ErrorCode => ERROR_CODES.some(code => code === value);

/**
 * Call a participant of another package. Its answer is data from outside this module: a throw, a result of the wrong
 * shape and an unknown error code all give INTERNAL, so a participant can neither crash the run nor print its own text.
 */
function callParticipant<T>(call: () => unknown, parse: (value: unknown) => T | undefined): Result<T> {
  try {
    const result: unknown = call();
    if (typeof result !== 'object' || result === null) return err('INTERNAL');
    const { ok: succeeded, value, error } = result as { ok?: unknown; value?: unknown; error?: { code?: unknown } | null };
    if (succeeded === true) {
      const parsed = parse(value);
      return parsed === undefined ? err('INTERNAL') : ok(parsed);
    }
    return succeeded === false && isErrorCode(error?.code) ? err(error.code) : err('INTERNAL');
  } catch {
    return err('INTERNAL');
  }
}

function forgetParticipants(registrations: readonly Registration[]): readonly ForgetParticipant[] {
  return registrations.flatMap(registration => (registration.forget === undefined ? [] : [registration.forget]));
}

/** A list of session ids, checked once, so that every participant and the archive get the same list: no repeat, in order. */
function parseSessionIds(args: readonly string[]): Result<readonly SessionId[]> {
  if (args.length === 0) return err('BAD_INPUT');
  if (args.length > MAX_FORGET_IDS) return err('INPUT_TOO_LARGE');
  const ids = new Set<SessionId>();
  for (const arg of args) {
    const id = parseSessionId(arg);
    if (!id.ok) return id;
    ids.add(id.value);
  }
  return ok([...ids]);
}

interface Prepared {
  readonly participant: ForgetParticipant;
  readonly token: string;
}

/**
 * `prepare` of every participant, in order. A participant with no data (NOT_FOUND) is skipped and is not completed. Any
 * other failure stops the run: the archive forget does not run, and a participant that is prepared keeps its block
 * until a retry (contract 9.1a).
 */
function prepareAll(p: ProjectRef, participants: readonly ForgetParticipant[], ids: readonly SessionId[]): Result<readonly Prepared[]> {
  const prepared: Prepared[] = [];
  for (const participant of participants) {
    const result = callParticipant(() => participant.prepare(p, ids), value => {
      const token = (value as { token?: unknown } | null)?.token;
      return typeof token === 'string' ? token : undefined;
    });
    if (result.ok) prepared.push({ participant, token: result.value });
    else if (result.error.code !== 'NOT_FOUND') return result;
  }
  return ok(prepared);
}

/** `complete` of every prepared participant, also after a failure, so that each one is told. The first failure is the answer. */
function completeAll(p: ProjectRef, prepared: readonly Prepared[], outcome: { readonly ok: boolean }): Result<void> {
  let first: Result<void> = ok(undefined);
  for (const { participant, token } of prepared) {
    const done = callParticipant(() => participant.complete(p, token, outcome), () => true);
    if (!done.ok && first.ok) first = done;
  }
  return first;
}

/**
 * `forget <session_id>...` (contract 9.1a, 7.5). The order is the one of the contract: `prepare` of every participant,
 * then the archive forget, then `complete` of every prepared participant with the outcome of the archive. Each module
 * loads first, so a failed load stops the run before any participant or the archive acts. A retry after any failure
 * runs every step again; the archive finishes a delete that stopped.
 */
async function forgetIds(args: readonly string[], context: ForgetContext): Promise<CommandResult> {
  const ids = parseSessionIds(args);
  if (!ids.ok) return failure(ids.error.code);
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return failure(project.error.code);
  const p = project.value;
  const registry = context.registry ?? defaultRegistry;
  const modules = await loadRegistrations(registry);
  if (!modules.ok) return failure(modules.error.code);
  const prepared = prepareAll(p, forgetParticipants(registry), ids.value);
  if (!prepared.ok) return failure(prepared.error.code);
  const archived = await forgetSessions(p, ids.value);
  const completed = completeAll(p, prepared.value, { ok: archived.ok });
  if (!archived.ok) return failure(archived.error.code);
  if (!completed.ok) return failure(completed.error.code);
  const { sessions } = archived.value;
  return success(`forgot ${counted(sessions, 'session')}`, SOURCE_NOTICE);
}

function parseRegex(args: readonly string[]): Result<RegExp> {
  const [source, ...extra] = args;
  // An empty pattern matches every text, so it is a slip and not a search.
  if (source === undefined || source.length === 0 || extra.length > 0) return err('BAD_INPUT');
  try {
    return ok(new RegExp(source));
  } catch {
    return err('BAD_INPUT');
  }
}

interface ItemHits {
  readonly itemIds: readonly string[];
  readonly complete: boolean;
}

/** An item id is printed only if it has the form of an id. Anything else is dropped, and the run is not clean. */
function parseHits(value: unknown): ItemHits | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { hits, complete } = value as { hits?: unknown; complete?: unknown };
  if (!Array.isArray(hits) || typeof complete !== 'boolean') return undefined;
  const itemIds: string[] = [];
  let clean = complete && hits.length <= MAX_HITS;
  for (const hit of (hits as readonly unknown[]).slice(0, MAX_HITS)) {
    const itemId = (hit as { itemId?: unknown } | null)?.itemId;
    if (typeof itemId === 'string' && ITEM_ID.test(itemId)) itemIds.push(itemId);
    else clean = false;
  }
  return { itemIds, complete: clean };
}

/**
 * `forget --match <regex>` (contract 7.5, 9.1a): list the sessions of the archive and the items of the participants
 * that still match. The archive scan runs first, then each participant with the same time budget. The output is session
 * ids and item ids, and never the matched text. A scan that did not finish, for any participant or the archive, is
 * reported as not clean, with the ids found so far, and the exit code is not zero. Each module loads first, and a
 * failed load stops the run before any scan. The run changes nothing.
 */
async function matchIds(args: readonly string[], context: ForgetContext): Promise<CommandResult> {
  const regex = parseRegex(args);
  if (!regex.ok) return failure(regex.error.code);
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return failure(project.error.code);
  const p = project.value;
  const registry = context.registry ?? defaultRegistry;
  const modules = await loadRegistrations(registry);
  if (!modules.ok) return failure(modules.error.code);
  const archived = await matchSessions(p, regex.value, MATCH_BUDGET_MS);
  if (!archived.ok) return failure(archived.error.code);
  const items = new Set<string>();
  let complete = archived.value.complete;
  for (const participant of forgetParticipants(registry)) {
    const result = callParticipant(() => participant.match(p, regex.value, MATCH_BUDGET_MS), parseHits);
    if (!result.ok) {
      complete = false;
      continue;
    }
    complete &&= result.value.complete;
    for (const itemId of result.value.itemIds) items.add(itemId);
  }
  const found = [
    ...archived.value.sessions.map(id => `session ${id}`),
    ...[...items].sort().map(id => `item ${id}`),
  ];
  // Clean needs both: nothing found and every scan finished.
  const clean = complete && found.length === 0;
  return {
    exitCode: complete ? 0 : 1,
    stdout: [...(clean ? ['clean'] : found), SOURCE_NOTICE],
    stderr: complete ? [] : [NOT_CLEAN],
  };
}

/** `forget <session_id>...` or `forget --match <regex>`. A refusal prints its code and the fixed message of the code. */
export function runForget(args: readonly string[], context: ForgetContext): Promise<CommandResult> {
  const [first, ...rest] = args;
  return first === '--match' ? matchIds(rest, context) : forgetIds(args, context);
}
