import type { AgentTable } from '@internal/archive';
import { ERROR_MESSAGES } from '@internal/contract';
import type { ErrorCode } from '@internal/contract';
import type { Registration } from '../registry.js';

/** What a lifecycle command needs from its caller. The bin passes the real values; a test passes its own. */
export interface CommandContext {
  readonly cwd: string;
  /** The node binary that runs the command and, later, the hooks. */
  readonly node: string;
  /** The entry that node runs (`process.argv[1]`). */
  readonly entry: string | undefined;
  readonly registry: readonly Registration[];
  /** The environment of the process, for the commands that locate the Claude Code folder. */
  readonly env?: NodeJS.ProcessEnv;
  /** A test seam, injected only: the agents of `init`. */
  readonly agents?: AgentTable;
  /** A test seam, injected only. It runs after the preflight and before the install lock. */
  readonly afterPreflight?: () => void;
  readonly progress?: (line: string) => void;
  readonly terminal?: boolean;
}

export interface CommandResult {
  readonly exitCode: 0 | 1;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

/** A count with its noun: `1 session`, `2 sessions`. */
export const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

export const success = (...lines: readonly string[]): CommandResult => ({ exitCode: 0, stdout: lines, stderr: [] });

/** A failure prints its code and the fixed message of the code. Nothing else: no path, no input, no exception text. */
export function failure(code: ErrorCode): CommandResult {
  return { exitCode: 1, stdout: [], stderr: [`${code}: ${ERROR_MESSAGES[code]}`] };
}
