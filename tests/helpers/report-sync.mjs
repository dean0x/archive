import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { NAMES } from '@internal/contract';

function report(name, original) {
  return function (...args) {
    process.stderr.write(`disk sync: ${name}\n`);
    return Reflect.apply(original, this, args);
  };
}

for (const name of ['fsync', 'fsyncSync', 'fdatasync', 'fdatasyncSync']) {
  fs[name] = report(name, fs[name]);
}
const openHandle = fs.promises.open;
fs.promises.open = async (...args) => {
  const handle = await openHandle(...args);
  for (const name of ['sync', 'datasync']) handle[name] = report(name, handle[name]);
  return handle;
};

if (process.env.FIXTURE_FAIL_MARK_WRITE === '1') {
  const markFds = new Set();
  const { close, closeSync, openSync, writeFile, writeFileSync } = fs;
  const ioError = () => Object.assign(new Error('fixture'), { code: 'EIO' });
  fs.openSync = (path, ...args) => {
    const fd = openSync(path, ...args);
    if (typeof path === 'string' && basename(dirname(path)) === NAMES.marksDir) markFds.add(fd);
    return fd;
  };
  fs.writeFile = (path, ...args) => {
    if (markFds.has(path)) return queueMicrotask(() => args.at(-1)(ioError()));
    return writeFile(path, ...args);
  };
  fs.writeFileSync = (path, ...args) => {
    if (markFds.has(path)) throw ioError();
    return writeFileSync(path, ...args);
  };
  fs.close = (fd, ...args) => { markFds.delete(fd); return close(fd, ...args); };
  fs.closeSync = fd => { markFds.delete(fd); return closeSync(fd); };
}

if (process.env.FIXTURE_REPORT_CURATION_START === '1') {
  // Keep the start within its deadline without a wall-clock assertion.
  Object.defineProperty(performance, 'now', { value: () => 0 });
  const { spawn } = childProcess;
  childProcess.spawn = (command, args, options) => {
    const child = spawn(command, args, options);
    if (args?.at(-1) === NAMES.curationWorkerCommand && child.pid !== undefined) {
      process.stderr.write('curation worker started\n');
    }
    return child;
  };
}

syncBuiltinESMExports();
