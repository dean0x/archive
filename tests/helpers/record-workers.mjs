// Load with `--import <this file>?to=<record>`. The process writes down the id of each detached Node process that it
// starts, before it can end, and that process does the same. A test waits for every id before it deletes a project.
// With `&wait=<ms>`, each started process begins late, as on a slow machine.
// With `&errors=<record>`, it also writes down each line that it adds to an error log, with the path of its program. The
// log itself does not name the program.
import childProcess from 'node:child_process';
import fs, { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

const self = new URL(import.meta.url);
const record = self.searchParams.get('to');
if (self.searchParams.has('started')) {
  await new Promise(resolve => setTimeout(resolve, Number(self.searchParams.get('wait') ?? 0)));
}
self.searchParams.set('started', '1');

const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => {
  if (options?.detached !== true || command !== process.execPath) return spawn(command, args, options);
  const child = spawn(command, ['--import', self.href, ...args], options);
  if (child.pid !== undefined) appendFileSync(record, `${child.pid}\n`);
  return child;
};

const errors = self.searchParams.get('errors');
if (errors !== null) {
  const { renameSync } = fs;
  fs.renameSync = (temp, path) => {
    // A writer renames a file with the older lines and its own line at the end over the log.
    const code = basename(path) === 'errors.log' ? JSON.parse(readFileSync(temp, 'utf8').trimEnd().split('\n').at(-1)).code : undefined;
    renameSync(temp, path);
    if (code !== undefined) appendFileSync(errors, `${JSON.stringify({ bin: process.argv[1], log: path, code })}\n`);
  };
}
syncBuiltinESMExports();
