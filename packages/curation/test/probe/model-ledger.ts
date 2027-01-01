import {
  closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  rmdirSync, writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ShellResult } from '../../src/core/errors.js';
import { curationErr } from '../../src/core/errors.js';

export const MAX_CALLS = 64;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function objectOf(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const body: unknown = JSON.parse(text);
    return isRecord(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const WRITE = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function readState(path: string, max: number): ShellResult<string> {
  try {
    const fd = openSync(path, READ);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) return err('UNTRUSTED_FILE');
      return ok(readFileSync(fd, 'utf8'));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return isMissing(error) ? ok('') : err('IO_ERROR');
  }
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, READ | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function syncWrite(path: string, flags: number, text: string): ShellResult<void> {
  try {
    const fd = openSync(path, WRITE | flags, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) return err('UNTRUSTED_FILE');
      writeFileSync(fd, text);
      fsyncSync(fd);
      return ok(undefined);
    } finally {
      closeSync(fd);
    }
  } catch {
    return err('IO_ERROR');
  }
}

interface State {
  readonly count: number;
  readonly lines: readonly Readonly<Record<string, unknown>>[];
}

function readLedger(dir: string): ShellResult<State> {
  const counter = readState(join(dir, 'counter'), 4);
  if (!counter.ok) return counter;
  if (counter.value !== '' && !/^(?:[1-9]|[1-5][0-9]|6[0-4])\n$/u.test(counter.value)) return err('UNTRUSTED_FILE');
  const count = Number(counter.value);
  const report = readState(join(dir, 'report.jsonl'), MAX_REPORT_BYTES);
  if (!report.ok) return report;
  const lines = report.value.split('\n');
  if (lines.pop() !== '' || lines.length !== count) return err('UNTRUSTED_FILE');
  const rows = lines.map(objectOf).filter((row): row is Readonly<Record<string, unknown>> =>
    row !== undefined && typeof row.part === 'string');
  return rows.length === count ? ok({ count, lines: rows }) : err('UNTRUSTED_FILE');
}

export interface Ledger {
  readonly dir: string;
  readonly state: State;
  readonly reserve: () => ShellResult<void>;
  readonly record: (line: Readonly<Record<string, unknown>>) => ShellResult<void>;
  readonly release: () => ShellResult<void>;
}

/** A private directory serializes parts. An interrupted call leaves its claim for audit. */
export function openLedger(path: string | undefined): ShellResult<Ledger> {
  if (path === undefined || !isAbsolute(path)) return err('BAD_INPUT');
  try {
    const dir = realpathSync(path);
    const home = userInfo().homedir;
    const stat = lstatSync(dir);
    if (dir === home || dir.startsWith(`${home}${sep}`) || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      return err('UNTRUSTED_FILE');
    }
    const lock = join(dir, 'running');
    try {
      mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'EEXIST'
        ? curationErr('CURATION_CLAIM_HELD') : err('IO_ERROR');
    }
    const state = readLedger(dir);
    if (!state.ok) return state;
    let count = state.value.count;
    let pending = false;
    let healthy = true;
    return ok({ dir, state: state.value,
      reserve: () => {
        if (pending || !healthy) return err('IO_ERROR');
        if (count >= MAX_CALLS) return curationErr('CURATION_SLOT_LIMIT');
        healthy = false;
        const next = join(lock, 'next');
        const written = syncWrite(next, constants.O_CREAT | constants.O_EXCL, `${count + 1}\n`);
        if (!written.ok) return written;
        try {
          renameSync(next, join(dir, 'counter'));
          syncDirectory(dir);
        } catch {
          return err('IO_ERROR');
        }
        count += 1;
        pending = true;
        healthy = true;
        return ok(undefined);
      },
      record: line => {
        if (!pending || !healthy) return err('IO_ERROR');
        const written = syncWrite(join(dir, 'report.jsonl'), constants.O_CREAT | constants.O_APPEND, `${JSON.stringify(line)}\n`);
        if (!written.ok) return written;
        try {
          syncDirectory(dir);
        } catch {
          return err('IO_ERROR');
        }
        pending = false;
        return ok(undefined);
      },
      release: () => {
        if (pending || !healthy) return err('IO_ERROR');
        try {
          rmdirSync(lock);
          return ok(undefined);
        } catch {
          return err('IO_ERROR');
        }
      },
    });
  } catch {
    return err('IO_ERROR');
  }
}
