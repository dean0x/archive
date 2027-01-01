import { AGENT_TABLE } from '../packages/archive/src/agents/table.ts';
import type { AgentRow } from '../packages/archive/src/agents/table.ts';
import { codeDrift, readResults } from '../tests/helpers/probe-results.ts';

/** What to print, and the exit code: 1 only if an active agent has a pass of another reader code. */
export function probesReport(
  table: readonly Pick<AgentRow, 'key' | 'active'>[], drift: ReturnType<typeof codeDrift>,
): { readonly lines: readonly string[]; readonly exitCode: 0 | 1 } {
  const active = (key: AgentRow['key']): boolean => table.some(row => row.key === key && row.active);
  const list = (keys: readonly AgentRow['key'][]): string =>
    keys.map(key => `${key} (${active(key) ? 'active' : 'not active'})`).join(', ') || 'none';
  return {
    lines: [
      `Reader code changed after the pass: ${list(drift.changed)}.`,
      `Pass with no reader code, so a change of the reader does not show: ${list(drift.unnamed)}.`,
    ],
    exitCode: drift.changed.some(active) ? 1 : 0,
  };
}

if (import.meta.main) {
  const report = probesReport(AGENT_TABLE, codeDrift(readResults()));
  process.stdout.write(`${report.lines.join('\n')}\n`);
  process.exitCode = report.exitCode;
}
