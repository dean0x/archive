// Preload for a child process: every `fsyncSync` takes 120 ms more, like the write of a log line on a slow disk.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const EXTRA_MS = 120;
const real = fs.fsyncSync;
fs.fsyncSync = fd => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, EXTRA_MS);
  real(fd);
};
syncBuiltinESMExports();
