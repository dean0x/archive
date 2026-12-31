import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_TABLE } from '../../packages/archive/src/agents/table.js';
import type { AgentRow } from '../../packages/archive/src/agents/table.js';

const PACKAGES = fileURLToPath(new URL('../../packages/', import.meta.url));

/** The built bin holds the source of each package, so an older build would run other code than the source. */
function assertBuilt(packages: string): void {
  const built = statSync(join(packages, 'cli', 'dist', 'bin.js'), { throwIfNoEntry: false })?.mtimeMs;
  if (built === undefined) throw new Error('There is no built bin. Run `npm run build` first.');
  for (const name of readdirSync(packages)) {
    const source = join(packages, name, 'src');
    if (!existsSync(source)) continue;
    const newer = readdirSync(source, { recursive: true, encoding: 'utf8' })
      .find(file => file.endsWith('.ts') && statSync(join(source, file)).mtimeMs > built);
    if (newer !== undefined) {
      throw new Error(`${name}/src/${newer} is newer than the built bin. Run \`npm run build\` first.`);
    }
  }
}

/**
 * Copy the built bin into a folder, with exactly Claude Code and the named agents active in its table, whatever the
 * released table has. Its workers run from the same copy. The product has no such switch, so only the copy of a probe or
 * of a test has another set. It stops if a source file is newer than the build: run `npm run build` first.
 */
export function activeBin(folder: string, ...keys: readonly AgentRow['key'][]): string {
  return activeBinFrom(PACKAGES, folder, ...keys);
}

/** As `activeBin`, from another packages folder, for the test of this helper. */
export function activeBinFrom(packages: string, folder: string, ...keys: readonly AgentRow['key'][]): string {
  assertBuilt(packages);
  const cli = join(packages, 'cli');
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
