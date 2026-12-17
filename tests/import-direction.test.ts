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

// One SQLite owner file per package. The hook-bundle test below keeps SQLite off the hook path.
const sqliteOwners: Readonly<Record<string, string>> = {
  [NAMES.archiveDir]: 'sqlite.ts',
  [NAMES.curationDir]: join('shell', 'db.ts'),
};

function ownsSqlite(name: string, file: string): boolean {
  return Object.hasOwn(sqliteOwners, name) && sqliteOwners[name] === file;
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

it('keeps package imports in their allowed direction and uses public entry points', () => {
  const forbidden: string[] = [];
  const archiveSources = join(packages, NAMES.archiveDir, 'src');
  const sqliteWrapper = join(archiveSources, 'sqlite');
  // The lock and the index database opener are the only files that use the wrapper.
  const sqliteClients = new Set(['lock.ts', join('index', 'db.ts')].map(file => join(archiveSources, file)));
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
        if ((!local && !external && !publicEntries.has(spec)) || (sqlite && !ownsSqlite(name, file))) {
          forbidden.push(`${name}/${file} -> ${spec}`);
        }
      }
    }
  }
  expect(forbidden).toEqual([]);
});

it('allows SQLite in exactly one owner file per package', () => {
  expect(ownsSqlite(NAMES.archiveDir, 'sqlite.ts')).toBe(true);
  expect(ownsSqlite(NAMES.curationDir, join('shell', 'db.ts'))).toBe(true);
  for (const [name, file] of [
    [NAMES.archiveDir, 'lock.ts'],
    [NAMES.archiveDir, join('shell', 'db.ts')],
    [NAMES.curationDir, 'sqlite.ts'],
    [NAMES.curationDir, join('shell', 'other.ts')],
    ['cli', 'sqlite.ts'],
    ['contract', 'sqlite.ts'],
    ['constructor', 'sqlite.ts'],
  ] as const) {
    expect(ownsSqlite(name, file), `${name}/${file}`).toBe(false);
  }
});

it('keeps the test seams out of the bin, the environment and the arguments', () => {
  // A seam is an injected option: a step observer or a pause point.
  const seam = /\bonStep\b|\bpause\??:\s*\(|\bpause\?\.\(/u;
  const holders: string[] = [];
  const offenders: string[] = [];
  for (const name of readdirSync(packages)) {
    const source = join(packages, name, 'src');
    if (!existsSync(source)) continue;
    for (const file of readdirSync(source, { recursive: true, encoding: 'utf8' }).filter(path => /\.[cm]?[jt]sx?$/u.test(path))) {
      const text = readFileSync(join(source, file), 'utf8');
      if (!seam.test(text)) continue;
      holders.push(join(name, file));
      if (name === 'cli' || /process\.(?:env|argv)/u.test(text)) offenders.push(join(name, file));
    }
  }
  expect(holders).toContain(join(NAMES.archiveDir, 'store', 'writer.ts'));
  expect(offenders).toEqual([]);
});

const dist = join(packages, 'cli', 'dist');

it('keeps SQLite and the runner worker off the bundled hook path', () => {
  const pending = [join(dist, 'bin.js')];
  const visited = new Set<string>();
  const forbidden: string[] = [];
  const skipped: string[] = [];
  const limit = readdirSync(dist).length;
  for (let i = 0; i < limit && pending.length > 0; i += 1) {
    const file = pending.shift();
    if (file === undefined) break;
    visited.add(file);
    const source = readFileSync(file, 'utf8');
    const heavy = /^\/\/ .*archive\/src\/(?:redact\/|(?:sqlite|lock|index|mcp|recall)(?:[./-]|$)).*/gmu;
    forbidden.push(...(source.match(heavy) ?? []));
    for (const id of importSpecifiers(source)) {
      // The detached capture worker, the lifecycle steps (install lock, purge, data folder), the doctor, the recall
      // engine, the MCP command, the MCP server and the maintenance run (forget, reindex, rerun, match) may load the lock,
      // SQLite and the runner. A hook never runs them: each is a dynamic import that its own command takes at the first call
      // (the internal command, `init`, `uninstall`, `doctor`, `recall`, `mcp`, `forget`, `redact` and `reindex`). The
      // feedback writer and the secret scan load at their first call (`appendFeedback`, `loadSecretScan`). The curation
      // lifecycle, its commands and its worker load the same way.
      if (/(?:^|\/)(?:capture-worker|worker|service|doctor|recall|engine|mcp|server|maintenance|feedback|public-scan|lifecycle|cli)-[A-Z0-9]{8}\.js$/u.test(id)) {
        skipped.push(id);
        continue;
      }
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
  // The fourteen dynamic edges exist, each target is in the build, and no walk went into any of them. The two `./worker`
  // edges are the runner worker of the archive and the curation worker.
  expect(skipped.map(id => id.replace(/-[A-Z0-9]{8}\.js$/u, '')).sort()).toEqual([
    './capture-worker', './cli', './doctor', './engine', './feedback', './lifecycle', './maintenance', './mcp',
    './public-scan', './recall', './server', './service', './worker', './worker',
  ]);
  const built = readdirSync(dist);
  for (const id of skipped) {
    expect(built).toContain(id.replace(/^\.\//u, ''));
    expect(visited.has(join(dist, id))).toBe(false);
  }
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

it('emits a standalone match worker at the absolute bundle path', async () => {
  expect(existsSync(join(dist, 'match-worker.js'))).toBe(true);
  const worker = new Worker(join(dist, 'match-worker.js'), { workerData: { source: 'qu+okka', flags: '' } });
  try {
    const response = new Promise((reply, reject) => worker.once('message', reply).once('error', reject));
    worker.postMessage({ id: 3, texts: ['plain text', 'a quuokka line'] });
    expect(await response).toEqual({ id: 3, hit: true });
  } finally {
    await worker.terminate();
  }
}, 2_000);
