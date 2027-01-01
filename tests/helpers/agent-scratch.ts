import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, sep } from 'node:path';

/**
 * A scratch machine for a run of a real coding agent: an empty home, a project folder, one folder for each program and
 * a child environment with no variable of this process. All prompts and files in it are invented.
 *
 * `ARCHIVE_PROOF_DIR` keeps the run in that folder for a look at the session files. A later run in the same folder uses
 * the installed programs again. Without it, the run goes to the temp folder and `close` removes it.
 */

const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
/** A port with no server, so a call that uses the proxy fails. */
const CLOSED_PROXY = 'http://127.0.0.1:9';
const INSTALL_TIMEOUT_MS = 480_000;
const OUTPUT_CAP = 4 * 1024 * 1024;

/** The real path of the longest part of the path that exists, with the missing rest joined again. */
function resolved(path: string): string {
  const missing: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...missing);
    } catch {
      if (dirname(at) === at) return path;
      missing.unshift(basename(at));
    }
  }
}

/** Stops the harness if the path is the real home folder or lies in it. `HOME` is not the source of the real home. */
export function assertScratchPath(path: string): void {
  const home = resolved(userInfo().homedir);
  const real = resolved(path);
  if (real === home || real.startsWith(home + sep)) throw new Error(`The harness stops: ${path} is in the real home folder`);
}

/**
 * Link a program of this computer into a scratch folder. The programs of a run have the system folders only on their
 * PATH and no network, so an agent that brings its own copy of ripgrep finds none.
 */
export function linkProgram(name: string, folder: string): void {
  const found = (process.env.PATH ?? '').split(delimiter).map(path => join(path, name)).find(path => existsSync(path));
  if (found === undefined) throw new Error(`The probe needs ${name} on the PATH of this computer.`);
  symlinkSync(realpathSync(found), join(folder, name));
}

export interface Exit {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly timeoutMs: number;
}

export interface Running {
  readonly child: ChildProcess;
  readonly exit: Promise<Exit>;
  /** Kills the child and each process of its group. */
  readonly kill: () => void;
}

export interface Scratch {
  readonly root: string;
  readonly home: string;
  /** The project folder of the invented session. */
  readonly work: string;
  /** Makes a folder below the root and returns its path. */
  readonly folder: (...parts: readonly string[]) => string;
  /** The environment of a child: PATH, HOME, TMPDIR, LANG, the XDG names, the proxy names and the given names. */
  readonly env: (extra: Readonly<Record<string, string>>) => NodeJS.ProcessEnv;
  /** Installs one package at one exact version with no install scripts, and returns its folder. */
  readonly install: (program: string, name: string, version: string) => Promise<string>;
  /** Starts a child with a hard time limit. */
  readonly start: (file: string, args: readonly string[], options: RunOptions) => Running;
  readonly run: (file: string, args: readonly string[], options: RunOptions) => Promise<Exit>;
  /** `pid elapsed command` of each process whose program lies below the root, or below the given folder. macOS only: `ps` of Linux gives no path. */
  readonly leftPrograms: (below?: string) => string[];
  /** Kills each process that `leftPrograms` gives. */
  readonly stopPrograms: (below?: string) => void;
  /** Kills each child that still runs. */
  readonly close: () => void;
}

export function createScratch(label: string): Scratch {
  const keep = process.env.ARCHIVE_PROOF_DIR;
  const base = keep === undefined || keep === '' ? mkdtempSync(join(tmpdir(), 'archive-proof-')) : keep;
  assertScratchPath(base);
  mkdirSync(join(base, label), { recursive: true });
  const root = realpathSync(join(base, label));
  const running = new Set<Running>();

  const folder = (...parts: readonly string[]): string => {
    const path = join(root, ...parts);
    assertScratchPath(path);
    mkdirSync(path, { recursive: true });
    return path;
  };
  // Each run starts with an empty home and project. Only the installed programs and the npm cache stay.
  for (const name of ['home', 'work', 'tmp']) rmSync(join(root, name), { recursive: true, force: true });
  const home = folder('home');
  const work = folder('work');
  const tmp = folder('tmp');

  const env = (extra: Readonly<Record<string, string>>): NodeJS.ProcessEnv => {
    const scratchPaths = {
      HOME: home,
      TMPDIR: tmp,
      XDG_CONFIG_HOME: folder('home', '.config'),
      XDG_DATA_HOME: folder('home', '.local', 'share'),
      XDG_STATE_HOME: folder('home', '.local', 'state'),
      XDG_CACHE_HOME: folder('home', '.cache'),
    };
    for (const path of [...Object.values(scratchPaths), ...Object.values(extra).filter(isAbsolute)]) assertScratchPath(path);
    return {
      PATH: SYSTEM_PATH.join(delimiter),
      LANG: 'en_US.UTF-8',
      ...scratchPaths,
      HTTP_PROXY: CLOSED_PROXY,
      HTTPS_PROXY: CLOSED_PROXY,
      ALL_PROXY: CLOSED_PROXY,
      http_proxy: CLOSED_PROXY,
      https_proxy: CLOSED_PROXY,
      all_proxy: CLOSED_PROXY,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      ...extra,
    };
  };

  const start = (file: string, args: readonly string[], options: RunOptions): Running => {
    assertScratchPath(options.cwd);
    // A group of its own, so that `kill` also reaches the processes that the program starts.
    const child = spawn(file, [...args], {
      cwd: options.cwd, env: options.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      timeout: options.timeoutMs, killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk.toString('utf8');
    });
    child.stdin?.on('error', () => {});
    const kill = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group ended already.
      }
    };
    const exit = new Promise<Exit>((done, fail) => {
      child.on('error', fail);
      child.on('close', (status, signal) => {
        kill();
        running.delete(entry);
        done({ status, signal, stdout, stderr });
      });
    });
    const entry: Running = { child, exit, kill };
    running.add(entry);
    return entry;
  };

  const run = (file: string, args: readonly string[], options: RunOptions): Promise<Exit> => {
    const started = start(file, args, options);
    started.child.stdin?.end();
    return started.exit;
  };

  const install = async (program: string, name: string, version: string): Promise<string> => {
    const prefix = folder('prefix', program);
    const installed = join(prefix, 'node_modules', ...name.split('/'));
    if (versionOf(installed) === version) return installed;
    if (readdirSync(prefix).length > 0) rmSync(prefix, { recursive: true, force: true });
    folder('prefix', program);
    // npm reads the registry, so it gets no proxy to a closed port. It still gets a scratch home and cache.
    const exit = await run(join(dirname(process.execPath), 'npm'),
      ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', prefix, `${name}@${version}`],
      {
        env: {
          PATH: [dirname(process.execPath), ...SYSTEM_PATH].join(delimiter),
          HOME: folder('npm-home'), TMPDIR: tmp, npm_config_cache: folder('npm-cache'),
        },
        cwd: prefix, timeoutMs: INSTALL_TIMEOUT_MS,
      });
    if (versionOf(installed) !== version) throw new Error(`${name}@${version} did not install: ${exit.stderr.slice(-800)}`);
    return installed;
  };

  const leftPrograms = (below: string = root): string[] => {
    const listed = spawnSync('/bin/ps', ['-axo', 'pid=,etime=,comm='], { encoding: 'utf8', timeout: 10_000 });
    if (listed.status !== 0) throw new Error('ps gave no list');
    return listed.stdout.split('\n').filter(line => line.includes(below + sep));
  };

  const stopPrograms = (below?: string): void => {
    for (const line of leftPrograms(below)) {
      try {
        process.kill(Number.parseInt(line, 10), 'SIGKILL');
      } catch {
        // The process ended already.
      }
    }
  };

  return {
    root, home, work, folder, env, install, start, run, leftPrograms, stopPrograms,
    close: () => {
      for (const entry of running) entry.kill();
      // A program can start a service that leaves its group. Its program file lies below the root, so it is ours.
      stopPrograms();
      if (keep === undefined || keep === '') rmSync(base, { recursive: true, force: true });
    },
  };
}

function versionOf(packageFolder: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(packageFolder, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}
