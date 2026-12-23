import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { DEVFLOW_DIR } from '../core/devflow-config.js';
import { inspectUserChain, readUserFile } from './fsguard.js';
import type { ChainPart } from './fsguard.js';
import type { GitPort } from './git.js';

const MAX_LEDGER_FILE_BYTES = 1024 * 1024;
const LEDGER_DIRS = [NAMES.curationDir, 'learning'] as const;
const LEDGER_FILES = ['decisions.md', 'pitfalls.md'] as const;

const folderChain = (dir: string): readonly ChainPart[] => [
  { name: DEVFLOW_DIR, kind: 'directory' }, { name: dir, kind: 'directory' },
];

/** Check for a ledger file without Git or a file read. An unsafe path is not a usable ledger file. */
export function legacyLedgerExists(root: string): boolean {
  return LEDGER_DIRS.some(dir => LEDGER_FILES.some(name => {
    const leaf = inspectUserChain(root, [...folderChain(dir), { name, kind: 'file' }]);
    return leaf.ok && leaf.value[3] !== undefined;
  }));
}

export type LegacyLedger =
  | { readonly kind: 'absent' | 'tracked' }
  | { readonly kind: 'readable'; readonly files: readonly string[] };

interface LedgerGit {
  readonly git: GitPort;
  readonly timeoutMs: number;
}

function readFolder(root: string, dir: string, { git, timeoutMs }: LedgerGit): Result<LegacyLedger> {
  const chain = folderChain(dir);
  const folder = inspectUserChain(root, chain);
  if (!folder.ok) return folder;
  if (folder.value[2] === undefined) return ok({ kind: 'absent' });
  // The Git port runs `git --literal-pathspecs ls-files -z -- <folder>` with a one-second limit.
  const tracked = git.isTracked(root, join(DEVFLOW_DIR, dir), timeoutMs);
  if (!tracked.ok) return tracked;
  if (tracked.value) return ok({ kind: 'tracked' });
  const files = [];
  for (const name of LEDGER_FILES) {
    const inspected = inspectUserChain(root, [...chain, { name, kind: 'file' }]);
    if (!inspected.ok) return inspected;
    const leaf = inspected.value[3];
    if (leaf === undefined) continue;
    if (leaf.size > BigInt(MAX_LEDGER_FILE_BYTES)) return err('INPUT_TOO_LARGE');
    files.push({ name, leaf });
  }
  if (files.length === 0) return ok({ kind: 'absent' });
  const texts: string[] = [];
  for (const { name, leaf } of files) {
    const read = readUserFile(join(root, DEVFLOW_DIR, dir, name), MAX_LEDGER_FILE_BYTES, leaf);
    if (!read.ok) return read;
    try {
      texts.push(new TextDecoder('utf-8', { fatal: true }).decode(read.value.bytes));
    } catch {
      return err('UNTRUSTED_FILE');
    }
  }
  return ok({ kind: 'readable', files: texts });
}

function readCheckout(root: string, deps: LedgerGit): Result<LegacyLedger> {
  for (const dir of LEDGER_DIRS) {
    const ledger = readFolder(root, dir, deps);
    if (!ledger.ok || ledger.value.kind !== 'absent') return ledger;
  }
  return ok({ kind: 'absent' });
}

/** A refusal in the main checkout does not permit a read in a different checkout. */
export function readLegacyLedger(p: ProjectRef, cwd: string, deps: LedgerGit): Result<LegacyLedger> {
  const main = readCheckout(p.root, deps);
  if (!main.ok || main.value.kind !== 'absent' || p.root === cwd) return main;
  const located = deps.git.checkout(cwd, deps.timeoutMs);
  if (!located.ok) return located;
  if (located.value.commonDir !== join(p.root, NAMES.gitDir)) return err('NOT_A_PROJECT');
  return located.value.root === p.root ? main : readCheckout(located.value.root, deps);
}
