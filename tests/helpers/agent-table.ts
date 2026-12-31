// Tables with fixed active rows, for tests that must not change when a release turns an agent on.
import { AGENT_TABLE } from '../../packages/archive/src/agents/table.js';
import type { AgentRow, AgentTable } from '../../packages/archive/src/agents/table.js';

/** A table with exactly Claude Code and the named agents active, and no version of a proof, whatever a release has. */
export const fixedTable = (...keys: readonly string[]): AgentTable =>
  AGENT_TABLE.map(({ proof: _, ...row }: AgentRow) => ({ ...row, active: row.key === 'claude-code' || keys.includes(row.key) }));

/** No other agent is active. */
export const CLAUDE_ONLY: AgentTable = fixedTable();
