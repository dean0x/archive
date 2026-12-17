import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Write a stand-in redaction worker into `dir` and return its path. A text that starts with `wait` blocks the thread,
 * `throw` throws, `exit` ends the thread and `invalid` sends a reply that is no valid reply. Any other text gives `ready`.
 */
export function writeFixtureWorker(dir: string): string {
  const path = join(dir, 'worker.mjs');
  writeFileSync(path, `
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', ([id, { text }]) => {
      if (text.startsWith('wait')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
      if (text === 'throw') throw new Error(text);
      if (text === 'exit') process.exit(0);
      if (text === 'invalid') return parentPort.postMessage(text);
      parentPort.postMessage([id, { text: 'ready', redactions: 0, truncated: false }]);
    });
  `);
  return path;
}
