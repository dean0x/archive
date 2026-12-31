import fs, { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread } from 'node:worker_threads';

// A preload for a child that runs the capture worker or the server (`node --import worker-meter.ts <bin> <command>`). At
// exit it writes the peak resident set size, the hold time of each exclusive lock transaction, the bytes that the
// process read with `node:fs` and the full passes of the scan of other agents to the file that `WORKER_METER_FILE`
// names. Each detached Node process that it starts is metered too, into that file name with a number after it. The
// measured code is not changed: the meter wraps the shared SQLite prototype and the functions of `node:fs`.
const file = process.env['WORKER_METER_FILE'];
if (file === undefined) throw new Error('WORKER_METER_FILE is not set');
/** Reads of files below this folder are counted apart. */
const sourceFolder = process.env['WORKER_METER_SOURCE'];

export interface WorkerMeter {
  /** The command of the process: the first argument of the bin. */
  readonly command: string;
  /** The peak resident set size of the whole process, in kilobytes. */
  readonly maxRssKb: number;
  /** One entry per lock hold, in milliseconds, from the start of the transaction to the end of its rollback. */
  readonly holdsMs: readonly number[];
  /** The bytes of the synchronous reads of `node:fs`. Module loading and the reads of SQLite are not in it. */
  readonly readBytes: number;
  /** Of `readBytes`, the bytes of files below `WORKER_METER_SOURCE`. */
  readonly sourceBytes: number;
  /** The full passes that this process ended: each new end that it wrote to the cache of the scan. */
  readonly passes: number;
}

const begun = new WeakMap<object, number>();
const holdsMs: number[] = [];
const exec = DatabaseSync.prototype.exec;

DatabaseSync.prototype.exec = function meteredExec(this: DatabaseSync, sql: string): void {
  exec.call(this, sql);
  if (sql === 'BEGIN EXCLUSIVE') {
    begun.set(this, performance.now());
  } else if (sql === 'ROLLBACK') {
    const start = begun.get(this);
    if (start !== undefined) holdsMs.push(performance.now() - start);
    begun.delete(this);
  }
};

let readBytes = 0;
let sourceBytes = 0;
let passes = 0;
/** True inside `readFileSync`, which can call `readSync` for bytes that are counted by its result. */
let whole = false;
const sourceFiles = new Set<number>();
const isSource = (path: unknown): boolean => sourceFolder !== undefined && String(path).startsWith(sourceFolder);
const { openSync, closeSync, readSync, renameSync } = fs;

function count(bytes: number, source: boolean): void {
  readBytes += bytes;
  if (source) sourceBytes += bytes;
}

fs.openSync = (...args: Parameters<typeof openSync>): number => {
  const fd = openSync(...args);
  if (isSource(args[0])) sourceFiles.add(fd);
  return fd;
};
fs.closeSync = (fd: number): void => {
  sourceFiles.delete(fd);
  closeSync(fd);
};
fs.readSync = ((...args: Parameters<typeof readSync>): number => {
  const bytes = readSync(...args);
  if (!whole) count(bytes, sourceFiles.has(args[0]));
  return bytes;
}) as typeof readSync;
const readWhole = fs.readFileSync;
fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: Parameters<typeof readWhole>[1]) => {
  whole = true;
  try {
    const content = readWhole(path, options);
    count(Buffer.byteLength(content), typeof path === 'number' ? sourceFiles.has(path) : isSource(path));
    return content;
  } finally {
    whole = false;
  }
}) as typeof readWhole;

const stampOf = (path: string): unknown => {
  try {
    return (JSON.parse(String(readWhole(path, 'utf8'))) as { stamp?: unknown }).stamp;
  } catch {
    return undefined;
  }
};
fs.renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
  if (String(to).endsWith('/agents-cache.json')) {
    const next = stampOf(String(from));
    if (typeof next === 'string' && next !== stampOf(String(to))) passes += 1;
  }
  renameSync(from, to);
};

let children = 0;
const { spawn } = childProcess;
childProcess.spawn = ((command: string, args: readonly string[], options: childProcess.SpawnOptions) => {
  if (options?.detached !== true || command !== process.execPath) return spawn(command, args, options);
  children += 1;
  const env = {
    ...options.env, WORKER_METER_FILE: `${file}.${children}`,
    ...(sourceFolder === undefined ? {} : { WORKER_METER_SOURCE: sourceFolder }),
  };
  return spawn(command, ['--import', import.meta.url, ...args], { ...options, env });
}) as typeof spawn;
syncBuiltinESMExports();

// A thread of the process runs this file too. Only the end of the process writes.
if (isMainThread) {
  process.on('exit', () => {
    const meter: WorkerMeter = {
      command: process.argv[2] ?? '', maxRssKb: process.resourceUsage().maxRSS, holdsMs, readBytes, sourceBytes, passes,
    };
    writeFileSync(file, JSON.stringify(meter));
  });
}
