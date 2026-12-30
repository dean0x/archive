import { err } from '@internal/contract';
import type { Result } from '@internal/contract';
import type { WorkerOptions, WorkerReport } from './worker.js';

/** What the cli knows: the path of its own bin, from which a worker starts the next one. */
export type WorkerStart = Pick<WorkerOptions, 'entry'>;

/**
 * Run the capture worker for the internal `capture-worker` command of the cli. The worker module loads at the first
 * call, so a hook process never loads the lock, SQLite or the redaction runner. A failure is a result, never a throw.
 */
export async function runCaptureWorker(env: NodeJS.ProcessEnv, options: WorkerStart = {}): Promise<Result<WorkerReport>> {
  try {
    const { runCaptureWorker: run } = await import('./worker.js');
    return await run(env, options);
  } catch {
    return err('INTERNAL');
  }
}
