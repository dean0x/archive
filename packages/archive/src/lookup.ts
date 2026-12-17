import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import type { McpStreams } from './mcp/server.js';
import type { ForgetReport, MatchReport, RerunReport, ReindexReport } from './maintenance.js';

type Engine = typeof import('./recall/engine.js');
type Maintenance = typeof import('./maintenance.js');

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

export async function searchRecall(p: ProjectRef, input: unknown): Promise<Result<string>> {
  const loaded = await loadEngine();
  return loaded.ok ? loaded.value.search(p, input) : loaded;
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

/** Forget sessions (contract 7.5): tombstones first, then the files, then a new index generation. */
export async function forgetSessions(p: ProjectRef, sessionIds: unknown): Promise<Result<ForgetReport>> {
  const loaded = await loadMaintenance();
  return loaded.ok ? loaded.value.forget(p, sessionIds) : loaded;
}

/** Build a new index generation from the record (contract 7.4). The cursor and every record stay. */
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
