import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';

// Usage: crash-child.ts write <step> <batch file>. The child kills itself with SIGKILL before the named write step.
const root = realpathSync(process.cwd());
const [, , action, step, batchFile] = process.argv;
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-')) process.exit(2);
if (action !== 'write' || step === undefined || batchFile === undefined) process.exit(2);

const project: typeof import('../../packages/archive/src/project.js') = await import(
  new URL('../../packages/archive/dist/project.js', import.meta.url).href
);
const writer: typeof import('../../packages/archive/src/store/writer.js') = await import(
  new URL('../../packages/archive/dist/store/writer.js', import.meta.url).href
);
const p = project.checkActiveProject(root);
if (!p.ok) process.exit(2);

const batch = JSON.parse(readFileSync(batchFile, 'utf8')) as import('../../packages/archive/src/store/writer.js').CaptureBatch;
const result = writer.writeBatch(p.value, batch, {
  onStep: reached => {
    if (reached === step) process.kill(process.pid, 'SIGKILL');
  },
});
process.stdout.write(JSON.stringify(result));
process.exitCode = result.ok ? 0 : 3;
