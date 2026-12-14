import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { NAMES } from '@internal/contract';
import { preProcessFile } from 'typescript';
import { expect, it } from 'vitest';

const packages = fileURLToPath(new URL('../packages/', import.meta.url));
const dependencies = {
  contract: [],
  [NAMES.archiveDir]: ['contract'],
  [NAMES.curationDir]: ['contract', NAMES.archiveDir],
  cli: ['contract', NAMES.archiveDir, NAMES.curationDir],
} satisfies Record<string, readonly string[]>;

function importSpecifiers(source: string): string[] {
  return preProcessFile(source, true, true).importedFiles.map(item => item.fileName);
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

it('keeps package imports in their allowed direction and uses public entry points', () => {
  const forbidden: string[] = [];
  const archiveSources = join(packages, NAMES.archiveDir, 'src');
  const sqliteWrapper = join(archiveSources, 'sqlite');
  const sqliteClients = new Set(['lock.ts', 'index.ts', 'recall.ts'].map(file => join(archiveSources, file)));
  for (const [name, allowed] of Object.entries(dependencies)) {
    const folder = join(packages, name);
    if (name === NAMES.curationDir && !existsSync(folder)) continue;
    const source = join(folder, 'src');
    const files = readdirSync(source, { recursive: true, encoding: 'utf8' });
    const publicEntries = new Set<string>(allowed.map(dep => `@internal/${dep}`));
    for (const file of files.filter(path => /\.[cm]?[jt]sx?$/u.test(path))) {
      for (const spec of importSpecifiers(readFileSync(join(source, file), 'utf8'))) {
        const target = resolve(source, dirname(file), spec);
        const local = spec.startsWith('.') && within(source, target);
        if ((spec.startsWith('.') || isAbsolute(spec)) && target.replace(/\.[cm]?[jt]sx?$/u, '') === sqliteWrapper &&
            !sqliteClients.has(join(source, file))) {
          forbidden.push(`${name}/${file} -> ${spec}`);
        }
        const external = !spec.startsWith('.') && !isAbsolute(spec) && !spec.startsWith('file:') &&
          !spec.startsWith('@internal/') && name !== 'contract';
        const sqlite = spec === 'node:sqlite' || spec === 'sqlite';
        const ownsSqlite = name === NAMES.archiveDir && file === 'sqlite.ts';
        if ((!local && !external && !publicEntries.has(spec)) || (sqlite && !ownsSqlite)) {
          forbidden.push(`${name}/${file} -> ${spec}`);
        }
      }
    }
  }
  expect(forbidden).toEqual([]);
});

const dist = join(packages, 'cli', 'dist');

it('keeps SQLite and the runner worker off the bundled hook path', () => {
  const pending = [join(dist, 'bin.js')];
  const visited = new Set<string>();
  const forbidden: string[] = [];
  const limit = readdirSync(dist).length;
  for (let i = 0; i < limit && pending.length > 0; i += 1) {
    const file = pending.shift();
    if (file === undefined) break;
    visited.add(file);
    const source = readFileSync(file, 'utf8');
    const heavy = /^\/\/ .*archive\/src\/(?:redact\/|(?:sqlite|lock|index|mcp|recall)(?:[./-]|$)).*/gmu;
    forbidden.push(...(source.match(heavy) ?? []));
    for (const id of importSpecifiers(source)) {
      if (/node:(?:sqlite|worker_threads)|(?:^|\/)(?:worker-entry|lock|index|mcp|recall)(?:[.-]|$)/u.test(id)) {
        forbidden.push(id);
      }
      if (id.startsWith('.')) {
        const target = resolve(dirname(file), id);
        if (!visited.has(target) && !pending.includes(target)) pending.push(target);
      }
    }
  }
  expect(pending).toEqual([]);
  expect([...visited]).toEqual(expect.arrayContaining([expect.stringMatching(/\/hook-[^/]+\.js$/u)]));
  expect(forbidden).toEqual([]);
});

it('emits a standalone worker entry at the absolute bundle path', async () => {
  expect(existsSync(join(dist, 'worker-entry.js'))).toBe(true);
  const worker = new Worker(join(dist, 'worker-entry.js'));
  try {
    const response = new Promise((reply, reject) => worker.once('message', reply).once('error', reject));
    worker.postMessage([1, { text: 'plain text', cap: 32, truncated: false }]);
    expect(await response).toEqual([1, { text: 'plain text', redactions: 0, truncated: false }]);
  } finally {
    await worker.terminate();
  }
}, 2_000);
