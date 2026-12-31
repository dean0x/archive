// Load with `--import <this file>?ms=<n>&to=<record>`. In a hook process, the first open or stat of the install record
// of curation takes `ms` longer, as on a slow computer, and the process writes `delayed` to the record. It also writes
// `lesson-worker` there for each lesson worker that it starts. Its children load none of this.
import childProcess from 'node:child_process';
import fs, { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const query = new URL(import.meta.url).searchParams;
const ms = Number(query.get('ms'));
const record = query.get('to');
const INSTALL_RECORD = 'curation-install';
const LESSON_WORKER = 'curation-worker';

if (process.argv.includes('hook')) {
  let waits = ms > 0;
  for (const name of ['openSync', 'lstatSync']) {
    const real = fs[name];
    fs[name] = (path, ...rest) => {
      if (waits && String(path).endsWith(INSTALL_RECORD)) {
        waits = false;
        appendFileSync(record, 'delayed\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      }
      return real(path, ...rest);
    };
  }
  const { spawn } = childProcess;
  childProcess.spawn = (command, args, options) => {
    if (args?.includes(LESSON_WORKER)) appendFileSync(record, 'lesson-worker\n');
    return spawn(command, args, options);
  };
  syncBuiltinESMExports();
}
