// A test worker that answers with hit indexes that name no text of the batch.
import { workerData } from 'node:worker_threads';

const { port, signal } = workerData;
port.on('message', () => {
  port.postMessage({ hits: [999] });
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
