// A worker thread for the busy-wait probe. It holds the RESERVED lock of one store for a fixed time, then lets go.
//   workerData.path    the store file
//   workerData.holdMs  how long to keep the lock after the "reserved" message
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

const { path, holdMs } = workerData;
const db = new DatabaseSync(path);
db.exec('BEGIN IMMEDIATE');
parentPort.postMessage('reserved');
setTimeout(() => {
  db.exec('ROLLBACK');
  db.close();
}, holdMs);
