import { spawn, spawnSync } from 'node:child_process';

interface ChildExit {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdinEpipe: boolean;
}

type ChildVerdict = ChildExit & { readonly kind: 'clean' | 'failed' };

export type StdinRunVerdict = ChildVerdict | { readonly kind: 'harness-error'; readonly error: Error };

export interface SpawnOutcome extends Omit<ChildExit, 'stdinEpipe'> {
  readonly error?: NodeJS.ErrnoException | undefined;
}

export interface StdinRunOptions {
  readonly input: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The kill limit of this run. The default is SPAWN_KILL_MS. */
  readonly killAfterMs?: number;
}

export function classifyStdinRun(outcome: SpawnOutcome): StdinRunVerdict {
  const { error, status, signal, stdout, stderr } = outcome;
  const stdinEpipe = error?.code === 'EPIPE';
  if (error !== undefined && !stdinEpipe) return { kind: 'harness-error', error };
  const kind = status === 0 && signal === null ? 'clean' : 'failed';
  return { kind, status, signal, stdout, stderr, stdinEpipe };
}

/** A child that runs longer than this is killed, so a hung command fails its test. */
export const SPAWN_KILL_MS = 10_000;

export function spawnWithStdin(file: string, args: readonly string[], options: StdinRunOptions): StdinRunVerdict {
  const { killAfterMs = SPAWN_KILL_MS, ...spawnOptions } = options;
  const result = spawnSync(file, args, {
    ...spawnOptions,
    shell: false,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: killAfterMs,
    killSignal: 'SIGKILL',
    maxBuffer: 1_048_576,
  });
  return classifyStdinRun({
    error: result.error,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  });
}

export interface ReadyChild {
  readonly ready: Promise<boolean>;
  readonly exit: Promise<number | null>;
  /** What the child wrote after its ready line, at most the first 1,000 characters. Complete when `exit` resolves. */
  readonly rest: () => string;
}

const REST_CHARS = 1_000;

export function spawnReadyChild(
  file: string, args: readonly string[], readyLine: string, cwd: string, timeoutMs = SPAWN_KILL_MS,
): ReadyChild {
  const child = spawn(file, args, {
    cwd, shell: false, stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs, killSignal: 'SIGKILL',
  });
  let rest = '';
  const ready = new Promise<boolean>(resolve => {
    let prefix = '';
    child.stdout.on('data', (chunk: Buffer) => {
      const wanted = readyLine.length - prefix.length;
      rest = (rest + chunk.subarray(wanted).toString('utf8')).slice(0, REST_CHARS);
      if (wanted === 0) return;
      prefix += chunk.subarray(0, wanted).toString('utf8');
      if (prefix.length === readyLine.length) resolve(prefix === readyLine);
    });
    child.once('error', () => resolve(false));
    child.once('close', () => resolve(false));
  });
  const exit = new Promise<number | null>(resolve => {
    child.once('close', resolve);
    child.once('error', () => resolve(null));
  });
  return { ready, exit, rest: () => rest };
}
