import { cpSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentRow } from '../../packages/archive/src/agents/table.js';

const cli = fileURLToPath(new URL('../../packages/cli/', import.meta.url));

/**
 * Copy the built bin into a folder, with the named agents active in its table. Its workers run from the same copy. The product has no such switch, so only the copy of a probe has the agents active. Run `npm run build` first.
 */
export function activeBin(folder: string, ...keys: readonly AgentRow['key'][]): string {
  cpSync(join(cli, 'dist'), join(folder, 'dist'), { recursive: true });
  cpSync(join(cli, 'package.json'), join(folder, 'package.json'));
  const chunks = readdirSync(join(folder, 'dist')).filter(one => one.endsWith('.js')).map(one => join(folder, 'dist', one));
  for (const key of keys) {
    // The first `active` after the key of the row, and none of a later row.
    const row = new RegExp(`(key: "${key}",(?:(?!key: ")[\\s\\S])*?active: )false`, 'u');
    let changed = 0;
    for (const path of chunks) {
      const text = readFileSync(path, 'utf8');
      if (!text.includes(`key: "${key}"`)) continue;
      const active = text.replace(row, '$1true');
      if (active === text) continue;
      writeFileSync(path, active);
      changed += 1;
    }
    if (changed !== 1) throw new Error(`The table of the built bin has ${changed} rows to change for ${key}`);
  }
  return join(folder, 'dist', 'bin.js');
}
