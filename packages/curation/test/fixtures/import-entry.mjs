import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import workerThreads from 'node:worker_threads';

const argv = Object.getOwnPropertyDescriptor(process, 'argv');
const attempts = [];
const refuse = name => function () {
  attempts.push(name);
  throw new Error(`The import tried to use ${name}.`);
};
childProcess.spawn = refuse('a child process');
workerThreads.Worker = refuse('a worker thread');
syncBuiltinESMExports();
Object.defineProperty(process, 'argv', { configurable: true, get: refuse('process.argv') });
try {
  await import('@dean0x/curation');
} finally {
  Object.defineProperty(process, 'argv', argv);
}
assert.deepEqual(attempts, []);
