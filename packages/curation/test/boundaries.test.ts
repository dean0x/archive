import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURATION_PACKAGE_NAME, ERROR_CODES, ERROR_MESSAGES, NAMES, err, ok } from '@internal/contract';
import type { ForgetParticipant, Result } from '@internal/contract';
import {
  createSourceFile, forEachChild, isCallExpression, isExportDeclaration, isExternalModuleReference, isFunctionDeclaration,
  isIdentifier, isImportDeclaration, isImportEqualsDeclaration, isImportTypeNode, isLiteralTypeNode, isNamedImports,
  isPropertyAccessExpression, isStringLiteral, isVariableDeclaration, ScriptTarget, SyntaxKind,
} from 'typescript';
import type { Node } from 'typescript';
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import { CURATION_ERROR_CODES, curationErr, toContractResult } from '../src/core/errors.js';
import type { ShellResult } from '../src/core/errors.js';
import * as curation from '../src/index.js';
import { claimStore } from '../src/shell/claims.js';
import { closeStore, createStore, openStore, openStoreReadOnly } from '../src/shell/db.js';
import type { Store, StoreArchive, StoreOptions } from '../src/shell/db.js';
import { logCurationError } from '../src/shell/errlog.js';
import { archive, noStages } from '../src/shell/ports.js';
import { completeForget, createForgetParticipant, failClosedChildren, prepareForget } from '../src/shell/purge.js';
import type { PurgeDeps } from '../src/shell/purge.js';
import { settleDebt } from '../src/shell/store.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import { sessionId } from './fixtures/real-archive.js';
import { stoppedClock } from './fixtures/busy.js';

useHomeTrap();

// ---- source scans ----

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const PACKAGES = resolve(SRC, '..', '..');

interface ImportRef {
  readonly spec: string;
  /** True when the import has no run-time effect: `import type`, `export type` or a type position. */
  readonly typeOnly: boolean;
  /** The imported names of a named import. */
  readonly names: readonly string[];
}

function sourceFiles(root: string): readonly string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.ts') && !file.endsWith('.d.ts'))
    .map(file => file.split(sep).join('/'))
    .sort();
}

function parse(path: string) {
  return createSourceFile(path, readFileSync(path, 'utf8'), ScriptTarget.ES2023, true);
}

/** Every module that a file names: imports, re-exports, dynamic imports, `require` and type imports. */
function importsOf(path: string): readonly ImportRef[] {
  const found: ImportRef[] = [];
  const visit = (node: Node): void => {
    if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const names = bindings !== undefined && isNamedImports(bindings)
        ? bindings.elements.map(element => (element.propertyName ?? element.name).text) : [];
      found.push({ spec: node.moduleSpecifier.text, typeOnly: clause?.isTypeOnly === true, names });
    } else if (isExportDeclaration(node) && node.moduleSpecifier !== undefined && isStringLiteral(node.moduleSpecifier)) {
      found.push({ spec: node.moduleSpecifier.text, typeOnly: node.isTypeOnly, names: [] });
    } else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference) &&
      isStringLiteral(node.moduleReference.expression)) {
      found.push({ spec: node.moduleReference.expression.text, typeOnly: false, names: [] });
    } else if (isCallExpression(node) && node.arguments[0] !== undefined && isStringLiteral(node.arguments[0]) &&
      (node.expression.kind === SyntaxKind.ImportKeyword || (isIdentifier(node.expression) && node.expression.text === 'require'))) {
      found.push({ spec: node.arguments[0].text, typeOnly: false, names: [] });
    } else if (isImportTypeNode(node) && isLiteralTypeNode(node.argument) && isStringLiteral(node.argument.literal)) {
      found.push({ spec: node.argument.literal.text, typeOnly: true, names: [] });
    }
    forEachChild(node, visit);
  };
  visit(parse(path));
  return found;
}

/** Identifiers that a file reads, without property names such as `x.process`. */
function identifiersOf(path: string): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (node: Node): void => {
    const member = isIdentifier(node) && isPropertyAccessExpression(node.parent) && node.parent.name === node;
    if (isIdentifier(node) && !member) names.add(node.text);
    forEachChild(node, visit);
  };
  visit(parse(path));
  return names;
}

/** Names that a file declares as a function or a variable. */
function declaredNames(path: string): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (node: Node): void => {
    if (isFunctionDeclaration(node) && node.name !== undefined) names.add(node.name.text);
    if (isVariableDeclaration(node) && isIdentifier(node.name)) names.add(node.name.text);
    forEachChild(node, visit);
  };
  visit(parse(path));
  return names;
}

function inFolder(folder: string): readonly string[] {
  return sourceFiles(join(SRC, folder)).map(file => `${folder}/${file}`);
}

const SHELL = inFolder('shell');
const CORE = inFolder('core');
const ALL = sourceFiles(SRC);

function specs(file: string): readonly string[] {
  return importsOf(join(SRC, file)).map(ref => ref.spec);
}

function filesImporting(match: (ref: ImportRef) => boolean): readonly string[] {
  return ALL.filter(file => importsOf(join(SRC, file)).some(match));
}

// The node modules that the shell uses. A new module needs a reviewer's decision, so it is named here.
const SHELL_NODE_MODULES: ReadonlySet<string> = new Set([
  'node:child_process', 'node:crypto', 'node:fs', 'node:os', 'node:path', 'node:perf_hooks', 'node:sqlite', 'node:worker_threads',
]);
const ARCHIVE_ENTRY = '@internal/archive';
const CONTRACT_ENTRY = '@internal/contract';
const IO_GLOBALS = ['process', 'require', 'fetch', 'globalThis', 'setTimeout', 'setInterval', 'console'] as const;

describe('package boundaries', () => {
  // TP-159
  it('keeps src/core free of I/O: contract and local imports only, no node module and no shell import', () => {
    expect(CORE.length).toBeGreaterThan(0);
    for (const file of CORE) {
      for (const spec of specs(file)) {
        const local = spec.startsWith('./') && !spec.slice(2).includes('/');
        expect(local || spec === CONTRACT_ENTRY, `${file} -> ${spec}`).toBe(true);
        expect(spec.startsWith('node:') || isBuiltin(spec) || spec.includes('shell'), `${file} -> ${spec}`).toBe(false);
      }
      const used = identifiersOf(join(SRC, file));
      for (const name of IO_GLOBALS) expect(used.has(name), `${file} uses ${name}`).toBe(false);
    }
  });

  // TP-159
  it('never lets src/core import src/shell', () => {
    const offenders = CORE.filter(file => importsOf(join(SRC, file)).some(ref => /(^|\/)shell(\/|$)/u.test(ref.spec)));
    expect(offenders).toEqual([]);
  });

  // TP-159
  it('lets the shell and the index import only the public archive and contract entries, local files and reviewed node modules', () => {
    const offenders: string[] = [];
    for (const file of [...SHELL, 'index.ts']) {
      for (const spec of specs(file)) {
        if (spec === ARCHIVE_ENTRY || spec === CONTRACT_ENTRY) continue;
        if (spec.startsWith('node:')) {
          if (!SHELL_NODE_MODULES.has(spec)) offenders.push(`${file} -> ${spec}`);
          continue;
        }
        const target = resolve(SRC, dirname(file), spec);
        const within = relative(SRC, target);
        const local = spec.startsWith('.') && within !== '' && !within.startsWith('..') && !isAbsolute(within);
        if (!local) offenders.push(`${file} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // TP-159
  it('names no deep path of another workspace package', () => {
    const deep = ALL.flatMap(file => specs(file).filter(spec => /^@internal\/[^/]+\/./u.test(spec) || /(^|\/)(archive|contract|cli)\/(src|dist)\b/u.test(spec)));
    expect(deep).toEqual([]);
  });

  // TP-159
  it('limits archive imports to the reviewed callers of the package entry', () => {
    expect(filesImporting(ref => ref.spec === ARCHIVE_ENTRY)).toEqual([
      'shell/db.ts', 'shell/errlog.ts', 'shell/fsguard.ts', 'shell/guarded-file.ts', 'shell/hook-archive.ts', 'shell/hooks.ts', 'shell/loader.ts',
      'shell/notes.ts', 'shell/ports.ts', 'shell/purge-files.ts', 'shell/runner-choice.ts', 'shell/spawn-hint.ts',
      'shell/store.ts', 'shell/worker.ts',
    ]);
  });

  // TP-159
  it('lets only src/shell/db.ts import node:sqlite', () => {
    const owners = filesImporting(ref => ref.spec === 'node:sqlite' || ref.spec === 'sqlite');
    expect(owners).toEqual(['shell/db.ts']);
  });

  // TP-159
  it('keeps the run-time file system imports in fsguard.ts', () => {
    const valueImporters = filesImporting(ref => !ref.typeOnly && /^(node:)?fs(\/promises)?$/u.test(ref.spec));
    expect(valueImporters).toEqual(['shell/fsguard.ts']);
  });

  // TP-159
  it('keeps the child process imports in git.ts, which runs git, launch.ts, which starts the worker, and spawn.ts, which starts the claude command', () => {
    expect(filesImporting(ref => !ref.typeOnly && ref.spec === 'node:child_process'))
      .toEqual(['shell/git.ts', 'shell/launch.ts', 'shell/spawn.ts']);
  });
});

// The hook path runs inside the hook process of the archive cli. It loads no SQLite, no thread and no child process
// (amendment R-3, hook path without SQLite). The walk follows every run-time import that stays inside the package,
// the dynamic ones too. A type-only import has no run-time effect and is not followed.
describe('the hook path imports', () => {
  const ROOTS = ['shell/loader.ts', 'shell/hooks.ts'];
  const FORBIDDEN_FILES = ['shell/db.ts', 'shell/spawn.ts'];
  const FORBIDDEN_MODULES = ['node:sqlite', 'node:worker_threads', 'node:child_process'];
  const MAX_STEPS = 10_000;

  /** Each file that the roots load at run time, with the specifiers that it names. */
  function reachable(roots: readonly string[]): ReadonlyMap<string, readonly string[]> {
    const reached = new Map<string, readonly string[]>();
    const queue = [...roots];
    for (let step = 0; step < MAX_STEPS && queue.length > 0; step += 1) {
      const file = queue.shift();
      if (file === undefined || reached.has(file)) continue;
      const refs = importsOf(join(SRC, file)).filter(ref => !ref.typeOnly);
      reached.set(file, refs.map(ref => ref.spec));
      for (const { spec } of refs) {
        if (!spec.startsWith('.')) continue;
        const target = relative(SRC, resolve(SRC, dirname(file), spec.replace(/\.js$/u, '.ts')));
        queue.push(target.split(sep).join('/'));
      }
    }
    expect(queue, 'the walk ended before the queue was empty').toEqual([]);
    return reached;
  }

  // TP-159
  it('reaches no store file, no spawn file, no SQLite, no worker thread and no child process from the loader or the hook handler', () => {
    const reached = reachable(ROOTS);

    expect([...reached.keys()]).toEqual(expect.arrayContaining(['shell/loader.ts', 'shell/hooks.ts', 'shell/guarded-file.ts', 'shell/spawn-hint.ts']));
    expect([...reached.keys()].filter(file => FORBIDDEN_FILES.includes(file))).toEqual([]);
    for (const [file, specs] of reached) {
      expect(specs.filter(spec => FORBIDDEN_MODULES.includes(spec)), file).toEqual([]);
    }
  });

  // TP-159
  it('lets the launcher start a process and nothing else that is forbidden', () => {
    const reached = reachable(['shell/launch.ts']);

    expect([...reached.keys()].filter(file => FORBIDDEN_FILES.includes(file))).toEqual([]);
    for (const [file, specs] of reached) {
      expect(specs.filter(spec => FORBIDDEN_MODULES.includes(spec) && spec !== 'node:child_process'), file).toEqual([]);
    }
  });

  // TP-159
  it('names the store, the command runner and the worker of the light entry only by dynamic import', () => {
    const source = readFileSync(join(SRC, 'index.ts'), 'utf8');

    const statics = [...source.matchAll(/^(?:import|export)\s(?!type\b)[^;]*?from\s'([^']+)';/gmu)].map(match => match[1]);
    const dynamics = [...source.matchAll(/\bimport\('([^']+)'\)/gu)].map(match => match[1]);

    expect(statics.sort()).toEqual([
      './core/model.js', './shell/hook-archive.js', './shell/hooks.js', './shell/launch.js', './shell/served-note-job.js',
      '@internal/contract',
    ]);
    expect(dynamics.sort()).toEqual(['./shell/cli.js', './shell/lifecycle.js', './shell/notes.js', './shell/worker.js']);
  });

  // TP-159
  it('would notice a forbidden file: the same walk from the lifecycle reaches the store, the spawn file and its modules', () => {
    const reached = reachable(['shell/lifecycle.ts']);
    const modules = [...reached.values()].flat();

    expect([...reached.keys()]).toEqual(expect.arrayContaining(FORBIDDEN_FILES));
    expect(modules).toEqual(expect.arrayContaining(FORBIDDEN_MODULES.filter(module => module !== 'node:worker_threads')));
  });

  // TP-159
  it('does not follow an import that is type-only, because it has no run-time effect', () => {
    const typeOnly = importsOf(join(SRC, 'shell/hooks.ts')).filter(ref => ref.typeOnly).map(ref => ref.spec);

    expect(typeOnly).toContain('./ports.js');
    expect(reachable(['shell/hooks.ts']).has('shell/ports.ts')).toBe(false);
  });
});

describe('no second path guard', () => {
  // TP-159
  it('keeps fsguard.ts a leaf that imports no archive and no local file, and limits its callers', () => {
    expect([...new Set(specs('shell/fsguard.ts'))].sort()).toEqual(['@internal/archive', '@internal/contract', 'node:fs', 'node:path']);
    const users = filesImporting(ref => /(^|\/)fsguard\.js$/u.test(ref.spec));
    expect(users).toEqual([
      'shell/children.ts', 'shell/db.ts', 'shell/devflow-switch.ts', 'shell/errlog.ts', 'shell/executable.ts', 'shell/guarded-file.ts',
      'shell/legacy-ledger.ts', 'shell/promote.ts', 'shell/purge-files.ts', 'shell/spawn-hint.ts', 'shell/spawn.ts', 'shell/store.ts',
    ]);
  });

  // TP-159
  it('calls the archive guardPath or checkClaudeDir in every file that uses fsguard.ts for a project path, and declares no guard of its own', () => {
    for (const file of [
      'shell/db.ts', 'shell/devflow-switch.ts', 'shell/errlog.ts', 'shell/guarded-file.ts', 'shell/promote.ts',
      'shell/purge-files.ts', 'shell/spawn-hint.ts', 'shell/store.ts',
    ]) {
      expect(readFileSync(join(SRC, file), 'utf8'), file).toMatch(/\.(guardPath|checkClaudeDir)\(/u);
    }
    const copies = ALL.filter(file => ['guardPath', 'checkActiveProject', 'checkClaudeDir'].some(name => declaredNames(join(SRC, file)).has(name)));
    expect(copies).toEqual([]);
  });

  // TP-159
  it('limits executable.ts to the checks of a file outside the project, which no project path guard covers', () => {
    const used = importsOf(join(SRC, 'shell/executable.ts')).filter(ref => /(^|\/)fsguard\.js$/u.test(ref.spec)).flatMap(ref => ref.names);
    expect([...used].sort()).toEqual(['diskIdentity', 'findOnPath', 'inspectExecutable', 'launcherTarget', 'physicalPath']);
  });

  // TP-159
  it('limits spawn.ts to the working folder under the temp root, which no project path guard covers, and the umask', () => {
    const used = importsOf(join(SRC, 'shell/spawn.ts')).filter(ref => !ref.typeOnly && /(^|\/)fsguard\.js$/u.test(ref.spec)).flatMap(ref => ref.names);
    expect([...used].sort()).toEqual(['createWorkFile', 'createWorkFolder', 'inspectTempRoot', 'removeWorkFolder', 'withUmask']);
  });

  // The archive decision is final: when the archive guard refuses a path, nothing is created or opened behind it.
  const FOLDER = join(NAMES.dataDir, NAMES.curationDir);
  const DB = join(FOLDER, 'curation.db');
  const LIMIT = { remainingMs: () => 2_000 };
  const opened: Store[] = [];
  afterEach(() => {
    for (const store of opened.splice(0)) closeStore(store);
  });

  function guard(refuse?: string): { readonly calls: string[]; readonly archive: StoreArchive & Pick<typeof archive, 'scanSecrets'> } {
    const calls: string[] = [];
    return {
      calls,
      archive: {
        scanSecrets: archive.scanSecrets,
        guardPath: (p, rel, mode) => {
          calls.push(`${mode}:${rel}`);
          return rel === refuse ? err('UNTRUSTED_FILE') : archive.guardPath(p, rel, mode);
        },
      },
    };
  }

  function good<T>(result: ShellResult<T>): T {
    if (!result.ok) throw new Error(result.error.code);
    return result.value;
  }

  function code<T>(result: ShellResult<T>): string | undefined {
    return result.ok ? undefined : result.error.code;
  }

  function options(over: StoreOptions['archive']): StoreOptions {
    return { deadline: LIMIT, ...(over === undefined ? {} : { archive: over }) };
  }

  const PATHS = [FOLDER, DB, `${DB}-journal`, `${DB}-wal`, `${DB}-shm`];

  // TP-159
  it('asks the archive guard first, then once for the database and each of its sidecars, for every kind of open', () => {
    const env = createTestProject();
    const created = guard();
    closeStore(good(createStore(env.project, options(created.archive))));
    expect(created.calls[0]).toBe(`write:${FOLDER}`);
    for (const rel of PATHS) expect(created.calls, `create ${rel}`).toContain(`write:${rel}`);

    for (const [open, mode] of [[openStore, 'write'], [openStoreReadOnly, 'read']] as const) {
      const opening = guard();
      closeStore(good(open(env.project, options(opening.archive))));
      expect(opening.calls[0]).toBe(`${mode}:${FOLDER}`);
      for (const rel of PATHS) expect(opening.calls, `${mode} ${rel}`).toContain(`${mode}:${rel}`);
    }
  });

  // TP-159
  it('creates nothing when the archive guard refuses the folder, and no database file when it refuses the database', () => {
    const folder = createTestProject();
    expect(code(createStore(folder.project, options(guard(FOLDER).archive)))).toBe('UNTRUSTED_FILE');
    expect(existsSync(join(folder.root, FOLDER))).toBe(false);

    const file = createTestProject();
    expect(code(createStore(file.project, options(guard(DB).archive)))).toBe('UNTRUSTED_FILE');
    expect(readdirSync(join(file.root, FOLDER))).toEqual([]);
  });

  // TP-159
  it.each(PATHS)('opens no store when the archive guard refuses %s', rel => {
    const env = createTestProject();
    closeStore(good(createStore(env.project, options(undefined))));
    const before = readFileSync(join(env.root, DB));

    expect(code(openStore(env.project, options(guard(rel).archive)))).toBe('UNTRUSTED_FILE');
    expect(code(openStoreReadOnly(env.project, options(guard(rel).archive)))).toBe('UNTRUSTED_FILE');
    expect(readFileSync(join(env.root, DB)).equals(before)).toBe(true);
    expect(readdirSync(join(env.root, FOLDER))).toEqual(['curation.db']);
  });

  // TP-159
  it('writes no error log line when the archive guard refuses the log or its folder', () => {
    const env = createTestProject();
    closeStore(good(createStore(env.project, options(undefined))));
    const log = join(FOLDER, NAMES.errorLog);

    for (const refuse of [FOLDER, log]) {
      const refused = logCurationError(env.project, { code: 'IO_ERROR' }, { archive: guard(refuse).archive });
      expect(refused, refuse).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    }
    expect(readdirSync(join(env.root, FOLDER))).toEqual(['curation.db']);
    expect(logCurationError(env.project, { code: 'IO_ERROR' }, { archive: guard().archive })).toEqual(ok(undefined));
    expect(readdirSync(join(env.root, FOLDER)).sort()).toEqual(['curation.db', NAMES.errorLog]);
  });

  // TP-159
  it('keeps purge debt and reports it open when the archive guard refuses the journal path', () => {
    const env = createTestProject();
    const store = good(createStore(env.project, options(undefined)));
    opened.push(store);
    const db = new DatabaseSync(join(env.root, DB));
    db.exec('UPDATE identity SET debt = 1');
    db.close();

    const refused = settleDebt(store, LIMIT, { archive: guard(`${DB}-journal`).archive, stages: noStages });
    expect(code(refused)).toBe('CURATION_PURGE_INCOMPLETE');
    const check = new DatabaseSync(join(env.root, DB), { readOnly: true });
    expect(check.prepare('SELECT debt FROM identity').all()).toEqual([{ debt: 1 }]);
    check.close();
    expect(good(settleDebt(store, LIMIT, { archive: guard().archive, stages: noStages }))).toEqual({ settled: true });
  });
});

describe('curation error codes', () => {
  const T0 = 1_700_000_000_000;
  const TOKEN = 'forget-token-0123456789';
  const opened: Store[] = [];
  afterEach(() => {
    for (const store of opened.splice(0)) closeStore(store);
  });

  function setup(): { readonly project: ReturnType<typeof createTestProject>; readonly store: Store; readonly deps: PurgeDeps } {
    const project = createTestProject();
    const created = createStore(project.project, { deadline: { remainingMs: () => 2_000 } });
    if (!created.ok) throw new Error(created.error.code);
    opened.push(created.value);
    const deps: PurgeDeps = {
      archive, stages: noStages, now: () => T0 + 100, busyMs: 500, clock: stoppedClock, children: failClosedChildren, newToken: () => TOKEN,
    };
    return { project, store: created.value, deps };
  }

  function crossed(result: Result<unknown>): string {
    if (result.ok) throw new Error('The call did not fail');
    return result.error.code;
  }

  function internal(result: ShellResult<unknown>): string {
    if (result.ok) throw new Error('The call did not fail');
    return result.error.code;
  }

  // TP-160
  it('keeps the curation codes apart from the contract codes', () => {
    expect(CURATION_ERROR_CODES.every(item => item.startsWith('CURATION_'))).toBe(true);
    expect(ERROR_CODES.some(item => item.startsWith('CURATION_'))).toBe(false);
    expect(CURATION_ERROR_CODES.filter(item => (ERROR_CODES as readonly string[]).includes(item))).toEqual([]);
  });

  // TP-160
  it('maps every curation code to a contract code with the contract message before a result crosses an archive API', () => {
    for (const item of CURATION_ERROR_CODES) {
      const mapped = toContractResult(curationErr(item));
      expect(mapped.ok).toBe(false);
      if (mapped.ok) continue;
      expect(ERROR_CODES as readonly string[], item).toContain(mapped.error.code);
      expect(mapped.error.code.startsWith('CURATION_'), item).toBe(false);
      expect(mapped, item).toEqual(err(mapped.error.code));
      expect(mapped.error.message).toBe(ERROR_MESSAGES[mapped.error.code]);
    }
    expect(toContractResult(err('LOCK_BUSY'))).toEqual(err('LOCK_BUSY'));
    expect(toContractResult(ok(3))).toEqual(ok(3));
  });

  // TP-160
  it('does not accept a curation failure as a contract result', () => {
    const failure = curationErr('CURATION_LIMIT');
    // @ts-expect-error A curation failure is not a contract Result, so it cannot cross a contract API.
    const crossing: Result<void> = failure;
    expect(crossing).toBe(failure);
    const participant: ForgetParticipant = createForgetParticipant();
    expect(Object.keys(participant).sort()).toEqual(['complete', 'match', 'prepare']);
  });

  // TP-160
  it('returns only contract codes from the forget participant when the library fails with a curation code', () => {
    const forget = createForgetParticipant({ newToken: () => TOKEN, now: () => T0 + 100, busyMs: 500, clock: stoppedClock });

    // CURATION_LIMIT: more sessions than one forget can name.
    const limit = setup();
    const many = Array.from({ length: 201 }, (_, index) => sessionId(index + 1));
    expect(internal(prepareForget(limit.store, limit.deps, many))).toBe('CURATION_LIMIT');
    expect(crossed(forget.prepare(limit.project.project, many))).toBe('LIMIT_TOO_LARGE');

    // CURATION_CLAIM_HELD: a live claim and no way to stop its child.
    const held = setup();
    const grant = claimStore(held.store, { nowMs: T0, pid: 4242, generation: 1, reserveSlot: false, newToken: () => 'claim-token-0123456789' }, { remainingMs: () => 2_000 });
    expect(grant.ok).toBe(true);
    expect(internal(prepareForget(held.store, held.deps, [sessionId(1)]))).toBe('CURATION_CLAIM_HELD');
    expect(crossed(forget.prepare(held.project.project, [sessionId(1)]))).toBe('LOCK_BUSY');

    // CURATION_PURGE_PENDING: a completed forget with no tombstone in the archive.
    const pending = setup();
    expect(prepareForget(pending.store, pending.deps, [sessionId(1)])).toEqual(ok({ token: TOKEN }));
    expect(internal(completeForget(pending.store, pending.deps, TOKEN, { ok: true }))).toBe('CURATION_PURGE_PENDING');
    expect(crossed(forget.complete(pending.project.project, TOKEN, { ok: true }))).toBe('CONCURRENT_CHANGE');
  });

  // TP-160
  it('returns a contract code when the store file is foreign, and still keeps the curation code inside', () => {
    const env = setup();
    closeStore(env.store);
    const db = new DatabaseSync(join(env.project.root, NAMES.dataDir, NAMES.curationDir, 'curation.db'));
    db.exec('CREATE TABLE foreign_table (id INTEGER)');
    db.close();
    const forget = createForgetParticipant({ now: () => T0 + 100, busyMs: 500, clock: stoppedClock });

    expect(internal(openStore(env.project.project, { deadline: { remainingMs: () => 2_000 } }))).toBe('CURATION_STORE_FOREIGN');
    expect(crossed(forget.prepare(env.project.project, [sessionId(1)]))).toBe('UNTRUSTED_FILE');
    expect(crossed(forget.complete(env.project.project, TOKEN, { ok: true }))).toBe('UNTRUSTED_FILE');
  });
});

describe('the package boundary: the activation sits in the cli, and the package exposes its light entry', () => {
  const REGISTRATION_SLOTS = ['HookHandler'];

  interface Manifest {
    readonly dependencies?: Record<string, string>;
    readonly devDependencies?: Record<string, string>;
    readonly scripts?: Record<string, string>;
  }

  function manifest(name: string): Manifest {
    return JSON.parse(readFileSync(join(PACKAGES, name, 'package.json'), 'utf8')) as Manifest;
  }

  // TP-163
  it('leaves the archive and the contract with no way to reach curation', () => {
    for (const name of ['archive', 'contract']) {
      const root = join(PACKAGES, name, 'src');
      const reaching = sourceFiles(root).filter(file => importsOf(join(root, file)).some(ref => /curation/iu.test(ref.spec)));
      expect(reaching, name).toEqual([]);
      const own = manifest(name);
      expect(Object.keys({ ...own.dependencies, ...own.devDependencies }), name).not.toContain(CURATION_PACKAGE_NAME);
    }
  });

  // TP-163
  it('types the lifecycle with the contract slots, and names the hook handler type in the hook module only', () => {
    const namesIn = (files: readonly string[]): readonly string[] =>
      files.flatMap(file => importsOf(join(SRC, file)).filter(ref => ref.spec === CONTRACT_ENTRY).flatMap(ref => ref.names));
    expect(namesIn(ALL.filter(file => file !== 'shell/hooks.ts')).filter(name => REGISTRATION_SLOTS.includes(name))).toEqual([]);
    expect(namesIn(['shell/hooks.ts'])).toEqual(expect.arrayContaining(REGISTRATION_SLOTS));
    expect(namesIn(ALL)).toEqual(expect.arrayContaining(['ForgetParticipant', 'Install', 'Uninstall', 'Doctor', 'PurgeParticipant']));
  });

  // TP-163
  it('exports the light entry, the lifecycle slots and the command doors', () => {
    expect(Object.keys(curation).sort()).toEqual([
      // `init` takes a curator by name, and names the program that writes the lessons.
      'checkUpgrade', 'chooseCurator', 'createHandlers', 'curatorNames', 'doctor', 'findCurator', 'forget', 'install', 'loadCuration',
      'missingRunnerNote', 'notesStoreVersion', 'openRunnerNote', 'parseCuratorModel', 'purge', 'runCurationCommand', 'runCurationWorker',
      'runNotesCommand', 'sessionLessons', 'setCuratorModel', 'triggerNoteJob', 'uninstall', 'writerNote',
    ]);
  });

  it('gives the public note job no way to replace the start of a process', () => {
    // `npm run check` reads this: the keys of the options are the whole public form.
    expectTypeOf<keyof curation.NoteJobOptions>().toEqualTypeOf<'entry' | 'env'>();
  });

  // TP-163
  it('ships no command line entry and has dependencies only for the build', () => {
    const own = manifest('curation');
    expect(own).not.toHaveProperty('bin');
    expect(own).not.toHaveProperty('dependencies');
    expect(Object.keys(own.scripts ?? {})).toEqual(['build']);
    expect(Object.keys(own.devDependencies ?? {}).sort()).toEqual(['@internal/archive', '@internal/contract', 'esbuild']);
  });
});
