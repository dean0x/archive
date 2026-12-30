// The doors of the package: each heavy module loads by a dynamic import at its first call, so a hook process never
// loads it. The doors are the recall engine (searchRecall, showRecall), the MCP server (runMcpServer), the maintenance
// run (planForget, forgetSessions, reindexArchive, rerunRedaction, matchSessions, addSession, letInSession), the
// feedback writer (appendFeedback), the secret scan (loadSecretScan) and the copy groups (copyGroups).
import { err, ok } from '@internal/contract';
import type { FeedbackInput, ProjectRef, Result, SessionId } from '@internal/contract';
import type { AgentServerOptions } from './mcp/agent.js';
import type { McpStreams, RecallTools } from './mcp/server.js';
import type {
  AddOptions, AddReport, ForgetPlanned, ForgetReport, ForgetSelection, LetInOptions, LetInReport, MatchReport, RerunReport,
  ReindexReport,
} from './maintenance.js';
import type { ReaderWaitChoice } from './recall/reader-wait.js';

type Engine = typeof import('./recall/engine.js');
type Maintenance = typeof import('./maintenance.js');
type Feedback = typeof import('./store/feedback.js');
type SecretScan = (text: string) => Result<{ hits: { ruleId: string; start: number; end: number }[] }>;

/** Node prints this one notice when `node:sqlite` loads. The notice is no news to the user of a recall command. */
function isSqliteNotice(warning: unknown, rest: readonly unknown[]): boolean {
  return typeof warning === 'string' && warning.startsWith('SQLite ') && rest[0] === 'ExperimentalWarning';
}

/** Run an import that loads SQLite, with that one notice hidden. A failed load is a result, never a throw. */
async function quietImport<T>(load: () => Promise<T>): Promise<Result<T>> {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!isSqliteNotice(warning, rest)) Reflect.apply(emit, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  try {
    return ok(await load());
  } catch {
    return err('INTERNAL');
  } finally {
    process.emitWarning = emit;
  }
}

// One load per process, so that the notice filter is set once and put back once.
let engine: Promise<Result<Engine>> | undefined;
let maintenance: Promise<Result<Maintenance>> | undefined;

/**
 * The recall engine loads at the first call, so a hook process never loads SQLite or the index (contract 9.5). A
 * failed load is a result, never a throw.
 */
function loadEngine(): Promise<Result<Engine>> {
  engine ??= quietImport(() => import('./recall/engine.js'));
  return engine;
}

/** The maintenance operations load at the first call of one of them, for the same reason. */
function loadMaintenance(): Promise<Result<Maintenance>> {
  maintenance ??= quietImport(() => import('./maintenance.js'));
  return maintenance;
}

/**
 * A search can wait a short time for a reader of the sessions of other agents. `choice` gives the table of agents and
 * the clock of that wait, for a caller that has its own.
 */
export async function searchRecall(p: ProjectRef, input: unknown, choice?: ReaderWaitChoice): Promise<Result<string>> {
  const loaded = await loadEngine();
  return loaded.ok ? loaded.value.searchAfterWait(p, input, choice) : loaded;
}

export async function showRecall(p: ProjectRef, input: unknown): Promise<Result<string>> {
  const loaded = await loadEngine();
  return loaded.ok ? loaded.value.show(p, input) : loaded;
}

type Server = typeof import('./mcp/server.js');

/** The MCP server loads at the start of the `mcp` command, so a hook process never loads it (contract 9.5). */
async function loadServer(): Promise<Result<Server>> {
  try {
    return ok(await import('./mcp/server.js'));
  } catch {
    return err('INTERNAL');
  }
}

/**
 * Serve the recall tools of an active project over the streams (contract 11). The tools are the two functions above,
 * so every call checks the project again and loads the engine at its first call.
 */
export async function runMcpServer(p: ProjectRef, streams: McpStreams): Promise<Result<void>> {
  const loaded = await loadServer();
  return loaded.ok
    ? loaded.value.startMcpServer(p, { search: input => searchRecall(p, input), show: input => showRecall(p, input) }, streams)
    : loaded;
}

/**
 * Serve the recall tools to another agent from the folder of the process. A project that may not be served gives a
 * quiet server, which loads no engine. A key that the table does not know is `BAD_INPUT`.
 */
export async function runAgentMcpServer(
  agent: string, streams: McpStreams, options: AgentServerOptions,
): Promise<Result<void>> {
  const server = await loadServer();
  if (!server.ok) return server;
  const loaded = await quietImport(server.value.loadAgent);
  if (!loaded.ok) return loaded;
  // The search of this server waits by the table that the server has.
  const tools = (p: ProjectRef): RecallTools => ({
    search: input => searchRecall(p, input, options.table === undefined ? {} : { table: options.table }),
    show: input => showRecall(p, input),
  });
  return server.value.startAgentMcpServer(
    dispatcher => loaded.value.openAgentSession(agent, options, tools, dispatcher), streams);
}

/** The sessions that a forget of these session ids or native ids deletes, and the copies that it only names. */
export async function planForget(p: ProjectRef, names: unknown): Promise<Result<ForgetSelection>> {
  const loaded = await loadMaintenance();
  return loaded.ok ? loaded.value.planForget(p, names) : loaded;
}

/**
 * Forget sessions (contract 7.5): tombstones first, then the files, then a new index generation. With `planned`, a store
 * that no longer gives that plan is `CONCURRENT_CHANGE`, with nothing deleted.
 */
export async function forgetSessions(
  p: ProjectRef, sessionIds: unknown, planned?: ForgetPlanned,
): Promise<Result<ForgetReport>> {
  const loaded = await loadMaintenance();
  return loaded.ok ? loaded.value.forget(p, sessionIds, planned) : loaded;
}

/** Store one send of one session in the public form. `p` is the project of the process folder. */
export async function addSession(p: ProjectRef, bytes: Uint8Array, options: AddOptions): Promise<Result<AddReport>> {
  const loaded = await loadMaintenance();
  return loaded.ok ? loaded.value.addSession(p, bytes, options) : loaded;
}

/** Let one held session in and start the worker. It takes one full session id. */
export async function letInSession(p: ProjectRef, sessionId: string, options: LetInOptions): Promise<Result<LetInReport>> {
  const loaded = await loadMaintenance();
  return loaded.ok ? loaded.value.letInSession(p, sessionId, options) : loaded;
}

/** Build a new index generation from the record (contract 5.4). The cursor and every record stay. */
export async function reindexArchive(p: ProjectRef): Promise<Result<ReindexReport>> {
  const loaded = await loadMaintenance();
  return loaded.ok ? loaded.value.reindex(p) : loaded;
}

/** Apply the current redaction rules to every stored string (contract 7.3). `env` names the Claude Code folder. */
export async function rerunRedaction(p: ProjectRef, env: unknown): Promise<Result<RerunReport>> {
  const loaded = await loadMaintenance();
  return loaded.ok ? loaded.value.rerunRedaction(p, env) : loaded;
}

/**
 * List the sessions whose stored events match a regex (contract 7.5). The regex runs in a thread that ends at the
 * time budget, so `complete: false` means that some text was not scanned. The report holds session ids only.
 */
export async function matchSessions(p: ProjectRef, regex: unknown, budgetMs: unknown): Promise<Result<MatchReport>> {
  const loaded = await loadMaintenance();
  return loaded.ok ? loaded.value.matchSessions(p, regex, budgetMs) : loaded;
}

// One load per process. The feedback writer loads the redaction runner and the lock, and the secret scan loads the
// redaction rules.
let feedback: Promise<Result<Feedback>> | undefined;
let secretScan: Promise<Result<SecretScan>> | undefined;

function loadFeedback(): Promise<Result<Feedback>> {
  feedback ??= import('./store/feedback.js').then(
    (loaded): Result<Feedback> => ok(loaded),
    (): Result<Feedback> => err('INTERNAL'),
  );
  return feedback;
}

type Copies = typeof import('./agents/copies.js');
let copies: Promise<Result<Copies>> | undefined;

function loadCopies(): Promise<Result<Copies>> {
  copies ??= import('./agents/copies.js').then(
    (loaded): Result<Copies> => ok(loaded),
    (): Result<Copies> => err('INTERNAL'),
  );
  return copies;
}

/**
 * Which of 1 to 1,000 sessions count as one source: each with the lowest session id of its group among them. The
 * module loads the redaction rules. A failed load is `INTERNAL`, never a throw.
 */
export async function copyGroups(
  p: ProjectRef, sessionIds: unknown,
): Promise<Result<ReadonlyMap<SessionId, SessionId>>> {
  const loaded = await loadCopies();
  return loaded.ok ? loaded.value.copyGroups(p, sessionIds) : loaded;
}

/** Append one feedback event (contract section 6). A failed load of the writer is `INTERNAL`, never a throw. */
export async function appendFeedback(p: ProjectRef, e: FeedbackInput, consent?: () => boolean): Promise<Result<{ id: string }>> {
  const loaded = await loadFeedback();
  return loaded.ok ? loaded.value.appendFeedback(p, e, consent) : loaded;
}

/**
 * The synchronous `scanSecrets` (contract section 7), loaded by a dynamic import. A caller off the hook path awaits it
 * once and then scans with no further wait. A failed load is `INTERNAL`, never a throw.
 */
export async function loadSecretScan(): Promise<Result<(text: string) => Result<{ hits: { ruleId: string; start: number; end: number }[] }>>> {
  secretScan ??= import('./public-scan.js').then(
    (loaded): Result<SecretScan> => ok(loaded.scanSecrets),
    (): Result<SecretScan> => err('INTERNAL'),
  );
  return secretScan;
}
