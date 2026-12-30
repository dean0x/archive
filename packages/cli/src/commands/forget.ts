import { checkActiveProject, forgetSessions, matchSessions, planForget } from '@internal/archive';
import type { ForgetSelection } from '@internal/archive';
import { ERROR_CODES, err, isAddedAgent, ok } from '@internal/contract';
import type { ErrorCode, ForgetParticipant, ProjectRef, Result, SessionId } from '@internal/contract';
import { registry as defaultRegistry } from '../registry.js';
import type { Registration } from '../registry.js';
import { loadRegistrations } from './load.js';
import { counted, failure } from './types.js';
import type { CommandResult } from './types.js';

/** The most sessions that one forget takes. It equals the bound of the archive forget, so a list is refused before any participant runs. */
export const MAX_FORGET_IDS = 1_000;
/** The most plans that one forget makes. A store that changes next to each of them gives `CONCURRENT_CHANGE`. */
export const MAX_FORGET_PLANS = 3;
/** The time that each scan of `forget --match` may take: the archive scan and each participant get the same value. */
export const MATCH_BUDGET_MS = 30_000;
/** The most ids of sessions with no known parent that one line lists. */
const MAX_LISTED = 10;
/** The most item ids that one participant may report. A participant that reports more is not clean. */
const MAX_HITS = 10_000;
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,127}$/u;
export const SOURCE_NOTICE = 'The source transcript keeps the text until Claude Code deletes it.';
const NOT_CLEAN = 'not clean: the search did not finish';
const AMBIGUOUS = 'not done: the native id fits more than one session. Use a full session id.';
const AGENT_LABELS: ReadonlyMap<string, string> = new Map([
  ['codex', 'Codex'], ['opencode', 'OpenCode'], ['goose', 'Goose'], ['pi', 'Pi'], ['kimi-code', 'Kimi Code'],
  ['qwen-code', 'Qwen Code'], ['gemini-cli', 'Gemini CLI'], ['crush', 'Crush'], ['cline', 'Cline'], ['aider', 'Aider'],
  ['copilot-cli', 'Copilot CLI'],
]);

/** The line that says who still has the text of a session of this agent. */
function sourceNotice(agent: string): string {
  if (agent === 'claude-code') return SOURCE_NOTICE;
  const label = AGENT_LABELS.get(agent) ?? (isAddedAgent(agent) ? agent : 'another agent');
  const line = `The source files of ${label} keep the text until ${label} deletes them.`;
  return agent === 'copilot-cli' ? `${line} The Copilot server also keeps a copy.` : line;
}

// With no agent of a record, the line is the one of Claude Code.
const sourceNotices = (agents: readonly string[]): readonly string[] =>
  (agents.length === 0 ? [SOURCE_NOTICE] : [...new Set(agents.map(sourceNotice))]);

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

/** The names that the person gave: session ids or native ids, no repeat, in order. An option is no name. */
function parseSessionIds(args: readonly string[]): Result<readonly string[]> {
  if (args.length === 0) return err('BAD_INPUT');
  if (args.length > MAX_FORGET_IDS) return err('INPUT_TOO_LARGE');
  return args.some(arg => arg.startsWith('-')) ? err('BAD_INPUT') : ok([...new Set(args)]);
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

type ForgetPlan = Extract<ForgetSelection, { kind: 'plan' }>;

const forgetCommand = (id: SessionId): string => `To forget it: archive forget ${id}`;

/** One line for each subagent session of the forget. They are on the output also when a later step fails. */
const subagentLines = (plan: ForgetPlan): readonly string[] =>
  plan.subagents.map(id => `subagent session in this forget: ${id}`);

function unplacedLines(ids: readonly SessionId[]): readonly string[] {
  if (ids.length === 0) return [];
  const [sessions, their, files] = ids.length === 1 ? ['session belongs', 'its', 'file'] : ['sessions belong', 'their', 'files'];
  const more = ids.length > MAX_LISTED ? ` and ${ids.length - MAX_LISTED} more` : '';
  return [
    `it is not known if ${ids.length} ${sessions} to this forget, because ${their} .agent.json ${files} can not be read: ` +
      `${ids.slice(0, MAX_LISTED).join(', ')}${more}`,
  ];
}

/** One line for each session that stays and can hold text of the forgotten ones. */
function stayingLines(plan: ForgetPlan): readonly string[] {
  const lines = (label: string, ids: readonly SessionId[]): readonly string[] =>
    ids.map(id => `${label}: ${id}. ${forgetCommand(id)}`);
  return [
    ...lines('copy with its own turns, not deleted', plan.kept),
    ...lines('likely copy, not deleted', plan.likely),
    ...lines('possible copy, not deleted', plan.possible),
    ...plan.left.map(({ sessionId, below }) =>
      `subagent session, not deleted: ${sessionId} (sessions below it: ${below}). ${forgetCommand(sessionId)}`),
    ...lines('the parent session can still hold text of the subagent, for example its result', plan.parents),
    ...unplacedLines(plan.unplaced),
  ];
}

/** The result of one plan and its forget. `changed` says that the archive gave `CONCURRENT_CHANGE`. */
interface Attempt {
  readonly result: CommandResult;
  readonly changed: boolean;
}

const ended = (result: CommandResult): Attempt => ({ result, changed: false });

async function forgetPlan(
  p: ProjectRef, names: readonly string[], participants: readonly ForgetParticipant[],
): Promise<Attempt> {
  const planned = await planForget(p, names);
  if (!planned.ok) return ended(failure(planned.error.code));
  const plan = planned.value;
  if (plan.kind === 'ambiguous') {
    return ended({ exitCode: 1, stdout: [], stderr: [AMBIGUOUS, ...plan.fits.map(id => `session ${id}#1`)] });
  }
  if (plan.sessions.length > MAX_FORGET_IDS) return ended(failure('INPUT_TOO_LARGE'));
  const stopped = (code: ErrorCode): CommandResult => ({ ...failure(code), stdout: subagentLines(plan) });
  const prepared = prepareAll(p, participants, plan.sessions);
  if (!prepared.ok) return ended(stopped(prepared.error.code));
  const archived = await forgetSessions(p, plan.sessions, { names, plan });
  const completed = completeAll(p, prepared.value, { ok: archived.ok });
  if (!archived.ok) {
    return { result: stopped(archived.error.code), changed: archived.error.code === 'CONCURRENT_CHANGE' };
  }
  if (!completed.ok) return ended(stopped(completed.error.code));
  const unrecognized = (archived.value.unrecognized ?? []).map(id =>
    `a later copy is not recognized: ${id}. Its .agent.json file could not be read.`);
  const warnings = [...unrecognized, ...stayingLines(plan)];
  return ended({
    exitCode: warnings.length === 0 ? 0 : 1,
    stdout: [
      `forgot ${counted(archived.value.sessions, 'session')}`, ...subagentLines(plan), ...warnings,
      ...sourceNotices(plan.agents),
    ],
    stderr: [],
  });
}

/**
 * `forget <name>...` (contract 9.1a, 7.5). A name is a session id or a native id. The plan adds each certain copy that
 * holds imported turns only, and the subagent sessions below each session that it deletes. A session that stays and can
 * hold text of them is named, and so is a deleted session whose later copy is not recognized; the exit code is then 1.
 * The order is the one of the contract: `prepare` of every participant with the final ids, then the archive forget, then
 * `complete` of every prepared participant with the outcome of the archive. Each module loads first, so a failed load
 * stops the run before any participant or the archive acts. A store that no longer gives the plan makes the archive
 * delete nothing, and all these steps run again with a new plan: the command asks no question, so no person has seen
 * the old one. The output is that of the last plan. A retry after any failure runs every step again; the archive
 * finishes a delete that stopped.
 */
async function forgetIds(args: readonly string[], context: ForgetContext): Promise<CommandResult> {
  const names = parseSessionIds(args);
  if (!names.ok) return failure(names.error.code);
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return failure(project.error.code);
  const registry = context.registry ?? defaultRegistry;
  const modules = await loadRegistrations(registry);
  if (!modules.ok) return failure(modules.error.code);
  const once = (): Promise<Attempt> => forgetPlan(project.value, names.value, forgetParticipants(registry));
  let attempt = await once();
  for (let plans = 1; attempt.changed && plans < MAX_FORGET_PLANS; plans += 1) attempt = await once();
  return attempt.result;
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
    stdout: [...(clean ? ['clean'] : found), ...sourceNotices(archived.value.agents ?? [])],
    stderr: complete ? [] : [NOT_CLEAN],
  };
}

/** `forget <session_id>...` or `forget --match <regex>`. A refusal prints its code and the fixed message of the code. */
export function runForget(args: readonly string[], context: ForgetContext): Promise<CommandResult> {
  const [first, ...rest] = args;
  return first === '--match' ? matchIds(rest, context) : forgetIds(args, context);
}
