// Load with `--import <this file>?to=<record>`. The process writes down the id of each detached Node process that it
// starts, before it can end, and that process does the same. A test waits for every id before it deletes a project.
// With `&wait=<ms>`, each started process begins late, as on a slow machine.
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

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
syncBuiltinESMExports();
