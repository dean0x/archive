import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { delimiter, isAbsolute } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { hookParts, insideRoot } from './hook-command.js';
import type { HookCommandSource } from './hook-command.js';

/**
 * The recall MCP server is registered only through the local scope of Claude Code (contract 9.6): `claude mcp add
 * --scope local`, `get` and `remove`, each by argv with no shell. This module never reads or writes `~/.claude.json`,
 * never writes `.mcp.json` and never writes an approval key.
 *
 * Claude Code keys the local scope by the main checkout of the repo, so one entry covers the repo and all its linked
 * worktrees. The project root of this tool is that same main checkout (contract 2.1), so one project owns one entry.
 */

const CLAUDE = 'claude';
const MCP_WORD = 'mcp';
const LOCAL_SCOPE = 'local';
const TIMEOUT_MS = 15_000;
const MAX_OUTPUT = 64 * 1024;
// Claude Code prints `No MCP server named "<name>". Configured servers: <list>`; older wording was `No MCP server found`.
const NOT_FOUND = /no mcp server (?:named|found)\b/iu;
// The first words of the `Scope:` line that `claude mcp get` prints for an entry of the local scope.
const LOCAL_SCOPE_TEXT = 'Local config';

/**
 * What a call finds:
 * - `registered`: an entry with our name whose command is exactly the module command.
 * - `foreign`: an entry with our name that is anything else. It stays as it is.
 * - `absent`: `claude` ran and holds no entry with our name.
 * - `unavailable`: `claude` is missing, did not answer in time or failed, so nothing is known.
 */
export type McpState = 'registered' | 'absent' | 'foreign' | 'unavailable';

export interface McpOptions {
  /** The environment that finds `claude` and runs it. Tests pass a PATH with a fake in it. */
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

type ClaudeRun = { readonly kind: 'ran'; readonly status: number; readonly output: string } | { readonly kind: 'none' };

/** The module command: this node binary and the cli entry that run `init`, with the `mcp` word. */
interface ModuleCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * A PATH entry that is relative, empty or inside the project root is dropped: the root is under the control of the
 * repo, and a `claude` there would run repo code. An entry that does not resolve is dropped too.
 */
function safePath(path: string | undefined, root: string): string {
  const kept: string[] = [];
  for (const entry of (path ?? '').split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    try {
      if (!insideRoot(root, realpathSync(entry))) kept.push(entry);
    } catch {
      continue;
    }
  }
  return kept.join(delimiter);
}

/** Run `claude` by argv with the project root as its working folder. Any failure to run is a value, never a throw. */
function runClaude(root: string, args: readonly string[], options: McpOptions): ClaudeRun {
  const path = safePath(options.env['PATH'], root);
  // An empty PATH would search the working folder, which is the project root.
  if (path === '') return { kind: 'none' };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) {
    if (typeof value === 'string' && key !== NAMES.projectRootEnv) env[key] = value;
  }
  env['PATH'] = path;
  env[NAMES.internalEnv] = '1';
  try {
    const run = spawnSync(CLAUDE, args, {
      cwd: root, env, shell: false, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      timeout: options.timeoutMs ?? TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT,
    });
    if (run.error !== undefined || run.status === null) return { kind: 'none' };
    return { kind: 'ran', status: run.status, output: `${run.stdout}\n${run.stderr}` };
  } catch {
    // An argument that the system refuses, such as a NUL in the environment, is a call that did not run.
    return { kind: 'none' };
  }
}

function moduleCommand(root: string, source: HookCommandSource): ModuleCommand | undefined {
  const parts = hookParts(root, source);
  return parts.ok ? { command: parts.value.node, args: [parts.value.entry, MCP_WORD] } : undefined;
}

/**
 * True when the text of `claude mcp get` describes an entry of the local scope with exactly the module command, the
 * same arguments, no URL and no environment variable. Any other shape is not ours.
 */
function isModuleEntry(output: string, expected: ModuleCommand): boolean {
  const seen = new Map<string, string>();
  let duplicate = false;
  let inEnvironment = false;
  let variables = 0;
  for (const raw of output.split('\n')) {
    const line = raw.replace(/\r$/u, '');
    const field = /^ {2}(Scope|Command|Args|URL): (.*)$/u.exec(line);
    if (field?.[1] !== undefined && field[2] !== undefined) {
      duplicate ||= seen.has(field[1]);
      seen.set(field[1], field[2]);
    }
    if (line === '  Environment:') inEnvironment = true;
    else if (/^ {4}\S/u.test(line) && inEnvironment) variables += 1;
    else inEnvironment = false;
  }
  return !duplicate && variables === 0 && !seen.has('URL') && seen.get('Scope')?.startsWith(LOCAL_SCOPE_TEXT) === true &&
    seen.get('Command') === expected.command && seen.get('Args') === expected.args.join(' ');
}

function inspect(root: string, expected: ModuleCommand, options: McpOptions): McpState {
  const run = runClaude(root, [MCP_WORD, 'get', NAMES.mcpServer], options);
  if (run.kind === 'none') return 'unavailable';
  if (run.status === 0) return isModuleEntry(run.output, expected) ? 'registered' : 'foreign';
  return NOT_FOUND.test(run.output) ? 'absent' : 'unavailable';
}

/**
 * Step 5 of `init` (contract 9.1): add the server if no entry has our name. An entry that is ours stays, and a foreign
 * entry stays and is reported. A missing `claude`, a failed `get` or a failed `add` never fails `init`: recall stays
 * CLI only and `doctor` reports it. `add` refuses an existing name, so a `get` that failed cannot lead to an overwrite.
 */
export function registerMcp(root: string, source: HookCommandSource, options: McpOptions): McpState {
  const expected = moduleCommand(root, source);
  if (expected === undefined) return 'unavailable';
  const found = inspect(root, expected, options);
  if (found === 'registered' || found === 'foreign') return found;
  const added = runClaude(
    root, [MCP_WORD, 'add', '--scope', LOCAL_SCOPE, NAMES.mcpServer, '--', expected.command, ...expected.args], options,
  );
  return added.kind === 'ran' && added.status === 0 ? 'registered' : found;
}

/**
 * The removal of `uninstall` (contract 9.1, 9.6). It removes the entry only when it is ours by exact command, and
 * keeps every other entry with the name. The entry is shared by the repo and all its worktrees, and so is the project,
 * so the project removes it once. When `claude` cannot tell, nothing is removed. An entry that is ours and that
 * `claude` cannot remove gives `IO_ERROR`, so a new `uninstall` tries again.
 */
export function removeMcp(root: string, source: HookCommandSource, options: McpOptions): Result<McpState> {
  const expected = moduleCommand(root, source);
  if (expected === undefined) return ok('unavailable');
  const found = inspect(root, expected, options);
  if (found !== 'registered') return ok(found);
  const removed = runClaude(root, [MCP_WORD, 'remove', NAMES.mcpServer, '-s', LOCAL_SCOPE], options);
  return removed.kind === 'ran' && removed.status === 0 ? ok('absent') : err('IO_ERROR');
}

/** The state that `doctor` reports. It changes nothing. */
export function mcpState(root: string, source: HookCommandSource, options: McpOptions): McpState {
  const expected = moduleCommand(root, source);
  return expected === undefined ? 'unavailable' : inspect(root, expected, options);
}
