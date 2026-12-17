import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

/** Every path under a folder with its type, mode and bytes, for a byte-identical comparison. */
export function snapshot(root: string, skip: readonly string[] = []): Record<string, string> {
  const entries: Record<string, string> = {};
  const pending = ['.'];
  for (let step = 0; step < 100_000; step += 1) {
    const relative = pending.pop();
    if (relative === undefined) break;
    const path = join(root, relative);
    const stat = lstatSync(path);
    const mode = (stat.mode & 0o7777).toString(8);
    if (stat.isSymbolicLink()) entries[relative] = `link ${readlinkSync(path)}`;
    else if (stat.isDirectory()) {
      entries[relative] = `dir ${mode}`;
      for (const name of readdirSync(path)) if (!skip.includes(join(relative, name))) pending.push(join(relative, name));
    } else entries[relative] = `file ${mode} ${readFileSync(path).toString('base64')}`;
  }
  return entries;
}
