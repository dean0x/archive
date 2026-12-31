import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { NAMES } from '@internal/contract';
import { createSourceFile, forEachChild, isCallExpression, preProcessFile, ScriptTarget } from 'typescript';
import type { Node } from 'typescript';
import { describe, expect, it } from 'vitest';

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
  // The lock, the index database opener and the pages of another agent's database are the only files that use the wrapper.
  const sqliteClients = new Set(['lock.ts', join('index', 'db.ts'), join('agents', 'database.ts')]
    .map(file => join(archiveSources, file)));
  const packageNames = new Map(Object.keys(dependencies).map(folder => {
    const manifest: unknown = JSON.parse(readFileSync(join(packages, folder, 'package.json'), 'utf8'));
    if (typeof manifest !== 'object' || manifest === null || !('name' in manifest) || typeof manifest.name !== 'string') {
      throw new Error(`Missing package name for ${folder}`);
    }
    return [folder, manifest.name] as const;
  }));
  const workspaceEntries = new Set(packageNames.values());
  for (const [name, allowed] of Object.entries(dependencies)) {
    const source = join(packages, name, 'src');
    const files = readdirSync(source, { recursive: true, encoding: 'utf8' });
    const publicEntries = new Set(allowed.map(dep => packageNames.get(dep)));
    for (const file of files.filter(path => /\.[cm]?[jt]sx?$/u.test(path))) {
      for (const spec of importSpecifiers(readFileSync(join(source, file), 'utf8'))) {
        const target = resolve(source, dirname(file), spec);
        const local = spec.startsWith('.') && within(source, target);
        if ((spec.startsWith('.') || isAbsolute(spec)) && target.replace(/\.[cm]?[jt]sx?$/u, '') === sqliteWrapper &&
            !sqliteClients.has(join(source, file))) {
          forbidden.push(`${name}/${file} -> ${spec}`);
        }
        const external = !spec.startsWith('.') && !isAbsolute(spec) && !spec.startsWith('file:') &&
          !spec.startsWith('@internal/') && !spec.startsWith('@dean0x/') && !workspaceEntries.has(spec) && name !== 'contract';
        const sqlite = spec === 'node:sqlite' || spec === 'sqlite';
        if ((!local && !external && !publicEntries.has(spec)) || (sqlite && !ownsSqlite(name, file))) {
          forbidden.push(`${name}/${file} -> ${spec}`);
        }
      }
    }
  }
  expect(forbidden).toEqual([]);
});

// `newFileMatches` (curation `shell/fsguard.ts`) and `connectionDescriptor` (archive `sqlite.ts`) hold only while no
// other thread of the process opens a store file. Before you add a file here, show that its thread opens no file.
const threadStarts = ['archive/src/match.ts', 'archive/src/redact/runner.ts', 'curation/src/shell/match.ts'];
const threadBodies = [
  'archive/src/match-worker.ts', 'archive/src/redact/worker-entry.ts', 'curation/src/shell/curation-match-worker.ts',
];
const threadModule = /^(?:node:)?worker_threads$/u;
const fileModule = /^(?:node:)?(?:fs|fs\/promises|sqlite|child_process|module)$/u;

function sourceImports(file: string): string[] {
  return importSpecifiers(readFileSync(join(packages, file), 'utf8'));
}

/** Each file that a thread body loads, over local imports and the contract, with its other imports. */
function threadImports(entry: string): { readonly files: readonly string[]; readonly modules: readonly string[] } {
  const files = new Set([entry]);
  const modules = new Set<string>();
  // A set gives the entries that are added in the loop too, each one time.
  for (const file of files) {
    for (const spec of sourceImports(file)) {
      if (spec === '@internal/contract') files.add('contract/src/index.ts');
      else if (spec.startsWith('.')) files.add(join(dirname(file), spec).replace(/\.js$/u, '.ts'));
      else modules.add(spec);
    }
  }
  return { files: [...files], modules: [...modules] };
}

it('starts only the reviewed threads, and no source file opens a file outside the main thread', () => {
  const sources = Object.keys(dependencies).flatMap(name =>
    readdirSync(join(packages, name, 'src'), { recursive: true, encoding: 'utf8' })
      .filter(path => /\.[cm]?[jt]sx?$/u.test(path)).map(path => join(name, 'src', path)));
  const importers = (module: RegExp) => sources.filter(file => sourceImports(file).some(spec => module.test(spec))).toSorted();
  expect(importers(threadModule)).toEqual([...threadStarts, ...threadBodies].toSorted());
  // The functions of this module open files on other threads.
  expect(importers(/^(?:node:)?fs\/promises$/u)).toEqual([]);
});

it.each(threadBodies)('loads no module that opens files into the thread of %s', entry => {
  const { files, modules } = threadImports(entry);
  expect(modules.filter(module => fileModule.test(module)), files.join(', ')).toEqual([]);
  expect(modules.some(module => threadModule.test(module))).toBe(true);
});

it('finds the modules that open files behind a local import', () => {
  expect(threadImports('archive/src/lock.ts').modules).toEqual(expect.arrayContaining(['node:fs', 'node:sqlite']));
});

const projectPaths =new Set(['NAMES.claudeDir', 'NAMES.gitDir', 'NAMES.nonGitInstallLock', 'DEVFLOW_DIR']);
const sourceJoins: Readonly<Record<string, string>> = {
  'capture/backfill.ts': 'join(root, folder)',
  'capture/catchup.ts': 'join(context.root, located.folder, id, NAMES.subagentsDir, key)',
  'capture/session-source.ts': 'join(root, folder)',
};

function storeJoins(file: string, text: string): string[] {
  const source = createSourceFile(file, text, ScriptTarget.Latest, true);
  const violations: string[] = [];
  let mapperJoin = file === 'guards.ts';
  const visit = (node: Node): void => {
    if (isCallExpression(node) && /(?:^|\.)(?:join|resolve)$/u.test(node.expression.getText(source))) {
      const [base, path] = node.arguments.map(arg => arg.getText(source));
      const call = node.getText(source);
      const projectRoot = base !== undefined && /(?:^|\.)root$/u.test(base);
      const store = path !== undefined && /^(?:NAMES\.dataDir\b|['"`]\.archive(?:[/\\'"`]|$))/u.test(path);
      if (mapperJoin && call === 'join(p.root, NAMES.dataDir)') mapperJoin = false;
      else if (path !== undefined && (store || (projectRoot && !projectPaths.has(path))) && call !== sourceJoins[file]) {
        violations.push(call);
      }
    }
    forEachChild(node, visit);
  };
  forEachChild(source, visit);
  return violations;
}

it('finds a planted project-root join, but permits logical store names and project settings', () => {
  const planted = 'path.join(project.root, logicalName)';
  expect(storeJoins('example.ts', `
    const logicalName = join(NAMES.dataDir, NAMES.state);
    const wrong = ${planted};
    const right = storePath(project, logicalName);
    const settings = join(project.root, NAMES.claudeDir, NAMES.settingsLocal);
  `)).toEqual([planted]);
});

it('builds store paths through storePath instead of joining them to the project root', () => {
  const violations: string[] = [];
  for (const name of [NAMES.archiveDir, NAMES.curationDir]) {
    const source = join(packages, name, 'src');
    for (const file of readdirSync(source, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.ts'))) {
      for (const call of storeJoins(file, readFileSync(join(source, file), 'utf8'))) {
        violations.push(`${name}/${file}: ${call}`);
      }
    }
  }
  expect(violations).toEqual([]);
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

interface ImportEdge {
  readonly id: string;
  /** The edge is a call `import(...)`, which loads its target at the first call, and not a static import. */
  readonly dynamic: boolean;
}

/** The text before a specifier that makes its import a call `import(`: the call, then any space, then the quote. */
const DYNAMIC_IMPORT_CALL = /\bimport\s*\(\s*["'`]?$/u;
const DYNAMIC_LOOKBEHIND = 32;

function importEdges(source: string): ImportEdge[] {
  return preProcessFile(source, true, true).importedFiles.map(item => ({
    id: item.fileName,
    dynamic: DYNAMIC_IMPORT_CALL.test(source.slice(Math.max(0, item.pos - DYNAMIC_LOOKBEHIND), item.pos)),
  }));
}

// The detached capture worker, the lifecycle steps (install lock, purge, data folder), the doctor, the recall
// engine, the MCP command, the MCP server and the maintenance run (forget, reindex, rerun, match) may load the lock,
// SQLite and the runner. A hook never runs them: each is a dynamic import that its own command takes at the first call
// (the internal command, `init`, `uninstall`, `doctor`, `recall`, `mcp`, `forget`, `redact` and `reindex`). The
// feedback writer, the secret scan and the copy groups load at their first call (`appendFeedback`, `loadSecretScan`,
// `copyGroups`). The curation lifecycle, its commands and its worker load the same way. The name of a chunk does not
// make it lazy: a static import of such a chunk loads it with its importer, so the walk follows that edge.
const LAZY_CHUNK = /(?:^|\/)(?:capture-worker|worker|service|doctor|recall|engine|mcp|server|maintenance|feedback|public-scan|copies|lifecycle|cli|notes)-[A-Z0-9]{8}\.js$/u;
const isLazyEdge = (edge: ImportEdge): boolean => edge.dynamic && LAZY_CHUNK.test(edge.id);

/** Walk the chunks that a hook loads, from the entry, at most `limit` chunks. `read` gives the text of a chunk. */
function walkHookPath(entry: string, limit: number, read: (file: string) => string) {
  const pending = [entry];
  const visited = new Set<string>();
  const forbidden: string[] = [];
  const skipped: string[] = [];
  for (let i = 0; i < limit && pending.length > 0; i += 1) {
    const file = pending.shift();
    if (file === undefined) break;
    visited.add(file);
    const source = read(file);
    const heavy = /^\/\/ .*archive\/src\/(?:redact\/|(?:agents\/database|sqlite|lock|index|mcp|recall)(?:[./-]|$)).*/gmu;
    const curationGit = /^\/\/ .*curation\/src\/shell\/git\.ts$/gmu;
    forbidden.push(...(source.match(heavy) ?? []), ...(source.match(curationGit) ?? []));
    for (const edge of importEdges(source)) {
      if (isLazyEdge(edge)) {
        skipped.push(edge.id);
        continue;
      }
      if (/node:(?:sqlite|worker_threads)|(?:^|\/)(?:worker-entry|lock|index|mcp|recall)(?:[.-]|$)/u.test(edge.id)) {
        forbidden.push(edge.id);
      }
      if (edge.id.startsWith('.')) {
        const target = resolve(dirname(file), edge.id);
        if (!visited.has(target) && !pending.includes(target)) pending.push(target);
      }
    }
  }
  return { pending, visited, forbidden, skipped };
}

it('classifies an import as lazy only when it is a dynamic import of a lazy chunk', () => {
  const source = [
    'import { a } from "./feedback-AAAAAAAA.js";',
    'const b = await import("./lifecycle-BBBBBBBB.js");',
    'const c = await import( "./hook-CCCCCCCC.js" );',
    'const d = await import(`./cli-DDDDDDDD.js`);',
  ].join('\n');

  expect(importEdges(source).map(edge => [edge.id, isLazyEdge(edge)])).toEqual([
    ['./feedback-AAAAAAAA.js', false], ['./lifecycle-BBBBBBBB.js', true], ['./hook-CCCCCCCC.js', false], ['./cli-DDDDDDDD.js', true],
  ]);
});

describe('the walk of the hook path', () => {
  const entry = '/dist/bin.js';
  const bundle = (lifecycleEdge: string): Readonly<Record<string, string>> => ({
    '/dist/bin.js': 'const { runHook } = await import("./hook-AAAAAAAA.js");',
    '/dist/hook-AAAAAAAA.js': lifecycleEdge,
    '/dist/lifecycle-BBBBBBBB.js': '// ../archive/src/sqlite.ts\nimport "node:sqlite";',
  });
  const walk = (files: Readonly<Record<string, string>>) => walkHookPath(entry, Object.keys(files).length, file => files[file] ?? '');

  it('finds SQLite behind a static import of a chunk that has the name of a lazy chunk', () => {
    const walked = walk(bundle('import { stop } from "./lifecycle-BBBBBBBB.js";'));

    expect(walked.skipped).toEqual([]);
    expect(walked.forbidden).toEqual(['// ../archive/src/sqlite.ts', 'node:sqlite']);
  });

  it('finds the pages of another database in a chunk of the hook path', () => {
    const walked = walk(bundle('// ../archive/src/agents/database.ts\nconst page = 1;'));

    expect(walked.forbidden).toEqual(['// ../archive/src/agents/database.ts']);
  });

  it('does not enter a chunk that a dynamic import loads at its first call', () => {
    const walked = walk(bundle('const { stop } = await import("./lifecycle-BBBBBBBB.js");'));

    expect(walked.skipped).toEqual(['./lifecycle-BBBBBBBB.js']);
    expect(walked.forbidden).toEqual([]);
    expect(walked.visited.has('/dist/lifecycle-BBBBBBBB.js')).toBe(false);
  });
});

it('keeps SQLite and the runner worker off the bundled hook path', () => {
  const { pending, visited, forbidden, skipped } = walkHookPath(join(dist, 'bin.js'), readdirSync(dist).length, file => readFileSync(file, 'utf8'));
  expect(pending).toEqual([]);
  expect([...visited]).toEqual(expect.arrayContaining([expect.stringMatching(/\/hook-[^/]+\.js$/u)]));
  expect(forbidden).toEqual([]);
  // The walk covers the start hook of another agent: its checks, the owner of who is served, and the two reads.
  const loaded = [...visited].map(file => readFileSync(file, 'utf8')).join('\n');
  const startHook = ['agents/start-hook', 'agents/served', 'agents/decision-read', 'install/machine-read', 'capture/spawn'];
  expect(startHook.filter(name => !loaded.includes(`archive/src/${name}.ts`))).toEqual([]);
  // Each dynamic target is in the build, and the walk did not enter it. The two `./worker`
  // edges are the runner worker of the archive and the curation worker.
  expect(skipped.map(id => id.replace(/-[A-Z0-9]{8}\.js$/u, '')).sort()).toEqual([
    './capture-worker', './cli', './copies', './doctor', './engine', './feedback', './lifecycle', './maintenance',
    './mcp', './notes', './public-scan', './recall', './server', './service', './worker', './worker',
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
});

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
});
