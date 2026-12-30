import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

// A second bound for a run whose test never calls `stop`.
const CHURN_LIMIT_MS = 30_000;

// The read keeps the file open long enough for a list of another thread to see it.
const CHURN = `
const { closeSync, openSync, readSync } = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const { file, halt, limitMs } = workerData;
const byte = Buffer.alloc(1);
const end = Date.now() + limitMs;
const churn = () => {
  const fd = openSync(file, 'r');
  readSync(fd, byte, 0, 1, 0);
  closeSync(fd);
};
churn();
parentPort.postMessage('ready');
while (Atomics.load(halt, 0) === 0 && Date.now() < end) churn();
`;

export interface FileChurn {
  stop(): Promise<void>;
}

/** Another thread of this process opens and closes `file` without a pause, from this call until `stop`. */
export async function startFileChurn(file: string): Promise<FileChurn> {
  writeFileSync(file, 'x', { mode: 0o600 });
  const halt = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(CHURN, { eval: true, workerData: { file, halt, limitMs: CHURN_LIMIT_MS } });
  await once(worker, 'message');
  return {
    stop: async () => {
      Atomics.store(halt, 0, 1);
      await worker.terminate();
    },
  };
}
