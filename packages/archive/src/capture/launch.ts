import { err } from '@internal/contract';
import type { Result } from '@internal/contract';
import type { WorkerReport } from './worker.js';

/**
 * Run the capture worker for the internal `capture-worker` command of the cli. The worker module loads at the first
 * call, so a hook process never loads the lock, SQLite or the redaction runner. A failure is a result, never a throw.
 */
export async function runCaptureWorker(env: NodeJS.ProcessEnv): Promise<Result<WorkerReport>> {
  try {
    const { runCaptureWorker: run } = await import('./worker.js');
    return await run(env);
  } catch {
    return err('INTERNAL');
  }
}
