import { spawnSync } from 'node:child_process';
import { existsSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { NAMES, ok } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE_CODE } from '../src/core/runners.js';
import { checkRecorded, executableIdentity, locateProgram } from '../src/shell/executable.js';
import type { FolderArchive } from '../src/shell/executable.js';
import { probeVersion, programEnv, realTimers, startProgram, stopWindowsTree, watch } from '../src/shell/spawn.js';
import type { ChildLike } from '../src/shell/spawn.js';

const SOURCE = fileURLToPath(new URL('./fixtures/windows-program.cs', import.meta.url));
const WAIT_MS = 30_000;
const POLL_MS = 50;
const ID_FILES = ['pid-0', 'pid-1', 'pid-2'];

function valueOf<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code: string } }): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
  for (let step = 0; step < WAIT_MS / POLL_MS; step += 1) {
    if (check()) return;
    await delay(POLL_MS);
  }
  throw new Error(message);
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ESRCH') return false;
    throw cause;
  }
}

function ownIds(dir: string, files = ID_FILES): number[] {
  return files.flatMap(file => {
    const path = join(dir, file);
    if (!existsSync(path)) return [];
    const pid = Number(readFileSync(path, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Expected a process ID');
    return [pid];
  });
}

async function cleanUp(dir: string, child: ChildLike): Promise<void> {
  writeFileSync(join(dir, 'cancel'), 'cancel');
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  // Stop each process by its own ID, even if the test never received the ready file.
  await waitFor(() => {
    const ids = new Set(ownIds(dir, [...ID_FILES, 'start-1', 'start-2']));
    if (child.pid !== undefined) ids.add(child.pid);
    const live = [...ids].filter(alive);
    for (const pid of live) process.kill(pid, 'SIGKILL');
    return live.length === 0;
  }, 'A stand-in child did not exit');
}

describe.skipIf(process.platform !== 'win32')('Claude Code on Windows', () => {
  let scratch: string | undefined;
  let native: string;
  let root: string;
  const archive: FolderArchive = { projectFolders: () => ok([root]) };
  const source = (): NodeJS.ProcessEnv => ({ SystemRoot: process.env.SystemRoot });
  const locate = (path: string) => locateProgram({ root }, archive, 'claude', { ...source(), Path: path });

  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(homedir(), 'curation-windows-')));
    root = join(scratch, 'project');
    mkdirSync(root);
    native = join(scratch, 'claude.exe');
    const csc = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const build = spawnSync(csc, ['/nologo', '/r:System.Web.Extensions.dll', `/out:${native}`, SOURCE], {
      shell: false, windowsHide: true, timeout: WAIT_MS, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 32_768,
    });
    expect(build.error).toBeUndefined();
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
  }, 45_000);

  afterAll(() => {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('finds a native program, a link and the program beside an npm launcher', () => {
    const base = valueOf(locate(join(native, '..')));
    expect(base).toMatchObject({ path: native, launcher: native });

    const linked = join(native, '..', 'links');
    mkdirSync(linked);
    const link = join(linked, 'claude.exe');
    symlinkSync(native, link, 'file');
    expect(valueOf(locate(linked))).toMatchObject({ path: native, launcher: link });

    const npm = join(native, '..', 'npm');
    const bin = join(npm, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    mkdirSync(bin, { recursive: true });
    const launcher = join(npm, 'claude.cmd');
    writeFileSync(launcher, '@exit /b 47\r\n');
    expect(locate(npm)).toMatchObject({ ok: false, error: { code: 'CURATION_LAUNCHER' } });
    expect(valueOf(locate(`${npm};${linked}`))).toMatchObject({ path: native, launcher: link });
    const exe = join(bin, 'claude.exe');
    copyFileSync(native, exe);
    expect(valueOf(locate(npm))).toMatchObject({ path: exe, launcher });
    const env = valueOf(programEnv({ root }, archive, { ...source(), Path: bin, TEMP: bin }, 'CLAUDE_CONFIG_DIR'));
    expect(valueOf(probeVersion(exe, env)).trim()).toBe('2.1.286 (Claude Code)');
  });

  it('keeps the record usable after the native program file changes', () => {
    const base = join(native, '..', 'replace');
    mkdirSync(base);
    const path = join(base, 'claude.exe');
    const next = join(base, 'next.exe');
    copyFileSync(native, path);
    copyFileSync(native, next);
    const record = valueOf(locate(base));
    expect(valueOf(checkRecorded({ root }, archive, record))).toEqual(record);
    renameSync(next, path);
    const updated = valueOf(checkRecorded({ root }, archive, record));
    expect(updated.path).toBe(path);
    expect(updated.ino).not.toBe(record.ino);
  });

  it('refuses a program inside the project, outside the accepted folders, or without the exe ending', () => {
    expect(executableIdentity({ root }, archive, native).ok).toBe(true);
    const projectProgram = join(root, 'claude.exe');
    copyFileSync(native, projectProgram);
    expect(locate(root)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(executableIdentity({ root }, archive, projectProgram)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    const noSuffix = join(native, '..', 'program.bin');
    copyFileSync(native, noSuffix);
    expect(executableIdentity({ root }, archive, noSuffix)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });

    const outside = mkdtempSync(join(homedir(), '..', 'curation-elsewhere-'));
    try {
      copyFileSync(native, join(outside, 'claude.exe'));
      expect(locate(outside)).toMatchObject({ ok: false, error: { code: 'CURATION_LAUNCHER' } });
      expect(valueOf(locate(`${outside};${join(native, '..')}`)).path).toBe(native);
      const accepted = locateProgram({ root }, archive, 'claude', { Path: outside, ProgramFiles: outside });
      expect(accepted.ok).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('passes the exact arguments and only the named variables with no console window', async () => {
    const dir = realpathSync(join(native, '..'));
    const vars = { ...source(), Path: `${root};${dir}`, USERPROFILE: homedir(), TEMP: dir, TMP: root, LANG: 'en',
      CLAUDE_CONFIG_DIR: dir, OTHER_VALUE: 'not for the program' };
    const env = valueOf(programEnv({ root }, archive, vars, 'CLAUDE_CONFIG_DIR'));
    const args = ['dump', 'with "quotes"', '', 'spaces and a slash\\', 'a&b'];
    const child = startProgram(native, args, dir, env);
    const run = watch(child, '', { runner: CLAUDE_CODE, stopTree: stopWindowsTree(vars), timers: realTimers,
      limits: { runMs: WAIT_MS, killMs: 5_000 } });
    try {
      expect(await run.exit).toEqual({ kind: 'closed', code: 0 });
      const dump: unknown = JSON.parse(run.output().stdout.toString('utf8'));
      expect(dump).toEqual({ args, console: false, env: {
        ...source(), PATH: dir, USERPROFILE: homedir(), TEMP: dir, TMP: dir, LANG: 'en',
        CLAUDE_CONFIG_DIR: dir, [NAMES.internalEnv]: '1',
      } });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 50_000);

  it.each(['request', 'timeout', 'output'])('stops the program, child and grandchild on %s', async trigger => {
    const dir = mkdtempSync(join(native, '..', 'tree-'));
    const vars = { ...source(), Path: join(native, '..'), TEMP: dir };
    const env = valueOf(programEnv({ root }, archive, vars, 'CLAUDE_CONFIG_DIR'));
    const child = startProgram(native, ['tree', '0'], dir, env);
    const timeout: (() => void)[] = [];
    const run = watch(child, '', { runner: CLAUDE_CODE, stopTree: stopWindowsTree(vars),
      limits: { runMs: 60_000, killMs: 5_000 }, timers: { set: (fn, ms) => {
        timeout.push(fn);
        return realTimers.set(fn, ms);
      } },
    });
    try {
      await waitFor(() => existsSync(join(dir, 'ready')) && ownIds(dir).length === 3, 'The process tree did not start');
      const ids = ownIds(dir);
      expect(ids[0]).toBe(child.pid);
      expect(new Set(ids).size).toBe(3);
      expect(ids.every(alive)).toBe(true);
      if (trigger === 'request') expect(await run.stop()).toEqual(ok(undefined));
      else if (trigger === 'timeout') timeout[0]?.();
      else writeFileSync(join(dir, 'write-output'), 'write output');
      expect(await run.exit).toMatchObject({ kind: 'closed' });
      expect(run.output().reason).toBe(trigger === 'request' ? 'stopped' : trigger === 'output' ? 'oversize' : 'timeout');
      await waitFor(() => ids.every(pid => !alive(pid)), 'A process in the tree did not stop');
    } finally {
      await cleanUp(dir, child);
    }
  }, 105_000);
});
