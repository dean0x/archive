// A test worker that answers every batch with an error reply.
import { workerData } from 'node:worker_threads';

const { port, signal } = workerData;
port.on('message', () => {
  port.postMessage({ error: true });
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
