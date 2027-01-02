import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const source = fileURLToPath(new URL('../src/', import.meta.url));
const platformReaders = {
  'agents/qwen.ts': 'Qwen uses lower case for its own session folder names on Windows.',
  'direct-git.ts': 'Only macOS can use the Git program from the developer tools.',
  'store/writer.ts': 'macOS can flush a group of writes with one folder flush.',
  'system.ts': 'The host selects its file rules here.',
};

it('limits host platform reads to the files that need them', () => {
  const platform: string[] = [];
  const uid: string[] = [];
  for (const entry of readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const path = join(entry.parentPath, entry.name);
    const name = relative(source, path).split(sep).join('/');
    const text = readFileSync(path, 'utf8');
    if (/\bprocess\s*(?:\.\s*platform\b|\[\s*['"]platform['"]\s*\])/u.test(text)) platform.push(name);
    if (/\bgetuid\b/u.test(text)) uid.push(name);
  }

  expect(platform.toSorted()).toEqual(Object.keys(platformReaders).toSorted());
  expect(uid).toEqual(['system.ts']);
});
