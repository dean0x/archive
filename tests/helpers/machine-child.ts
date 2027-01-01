import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { holdAt } from './barrier.ts';

// One of two processes that add entries to the machine file at the same time.
const [, , home, barrier, name] = process.argv;
if (home === undefined || barrier === undefined || name === undefined) process.exit(2);
// Only a scratch home inside the home of the test.
if (dirname(home) !== realpathSync(homedir()) || !basename(home).startsWith('home-')) process.exit(2);

const machine: typeof import('../../packages/archive/src/install/machine-file.js') = await import(
  new URL('../../packages/archive/dist/install/machine-file.js', import.meta.url).href
);

process.stdout.write('ready\n');
holdAt(barrier, name);
for (let index = 0; index < 25; index += 1) {
  const written = machine.setEntry({
    agent: 'codex', kind: 'mcp', way: 'insert', file: join('/invented', name, `${index}.json`), text: '{}', backup: null,
  }, home);
  if (!written.ok) {
    process.stdout.write(written.error.code);
    process.exitCode = 3;
    break;
  }
}
