import { runCaptureWorker } from '@internal/archive';

/**
 * The internal `capture-worker` command. The detached process that a hook started runs it with the allow-listed
 * environment. The result is for the caller of the function: the process never prints, and its exit code is zero.
 */
export async function runCaptureWorkerCommand(): Promise<void> {
  await runCaptureWorker(process.env);
}
