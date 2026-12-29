import { runCaptureWorker } from '@internal/archive';

/**
 * The internal `capture-worker` command. The detached process that a hook started runs it with the allow-listed
 * environment. The result is for the caller of the function: the process never prints, and its exit code is zero.
 */
export async function runCaptureWorkerCommand(): Promise<void> {
  // The path of this bin, so that a worker with more to do can start the next one.
  const entry = process.argv[1];
  await runCaptureWorker(process.env, entry === undefined ? {} : { entry });
}
