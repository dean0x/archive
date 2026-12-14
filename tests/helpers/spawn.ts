import { spawnSync } from 'node:child_process';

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
}

export function classifyStdinRun(outcome: SpawnOutcome): StdinRunVerdict {
  const { error, status, signal, stdout, stderr } = outcome;
  const stdinEpipe = error?.code === 'EPIPE';
  if (error !== undefined && !stdinEpipe) return { kind: 'harness-error', error };
  const kind = status === 0 && signal === null ? 'clean' : 'failed';
  return { kind, status, signal, stdout, stderr, stdinEpipe };
}

export function spawnWithStdin(file: string, args: readonly string[], options: StdinRunOptions): StdinRunVerdict {
  const result = spawnSync(file, args, {
    ...options,
    shell: false,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 5_000,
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
