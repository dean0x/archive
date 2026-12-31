import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_TABLE } from '../../packages/archive/src/agents/table.js';
import type { AgentRow } from '../../packages/archive/src/agents/table.js';

const cli = fileURLToPath(new URL('../../packages/cli/', import.meta.url));

/**
 * Copy the built bin into a folder, with exactly Claude Code and the named agents active in its table, whatever the
 * released table has. Its workers run from the same copy. The product has no such switch, so only the copy of a probe or
 * of a test has another set. Run `npm run build` first.
 */
export function activeBin(folder: string, ...keys: readonly AgentRow['key'][]): string {
  // The names of the chunks change with each build, so a folder that is used again would keep old ones.
  rmSync(join(folder, 'dist'), { recursive: true, force: true });
  cpSync(join(cli, 'dist'), join(folder, 'dist'), { recursive: true });
  cpSync(join(cli, 'package.json'), join(folder, 'package.json'));
  const chunks = readdirSync(join(folder, 'dist')).filter(one => one.endsWith('.js')).map(one => join(folder, 'dist', one));
  for (const key of new Set([...AGENT_TABLE.map(one => one.key), ...keys])) {
    // The first `active` after the key of the row, and none of a later row.
    const row = new RegExp(`(key: "${key}",(?:(?!key: ")[\\s\\S])*?active: )(?:true|false)`, 'u');
    const active = key === 'claude-code' || keys.includes(key);
    let found = 0;
    for (const path of chunks) {
      const text = readFileSync(path, 'utf8');
      if (!row.test(text)) continue;
      writeFileSync(path, text.replace(row, `$1${active}`));
      found += 1;
    }
    if (found !== 1) throw new Error(`The table of the built bin has ${found} rows for ${key}`);
  }
  return join(folder, 'dist', 'bin.js');
}
