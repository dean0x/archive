import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { holdAt } from './barrier.ts';

// Usage: interleave-child.ts write <point> <barrier folder> <batch file>.
// The child holds at the named write step or pause point until the test releases it.
const root = realpathSync(process.cwd());
const [, , action, point, barrier, batchFile] = process.argv;
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-')) process.exit(2);
if (action !== 'write' || point === undefined || barrier === undefined || batchFile === undefined) process.exit(2);

const project: typeof import('../../packages/archive/src/project.js') = await import(
  new URL('../../packages/archive/dist/project.js', import.meta.url).href
);
const writer: typeof import('../../packages/archive/src/store/writer.js') = await import(
  new URL('../../packages/archive/dist/store/writer.js', import.meta.url).href
);
const p = project.checkActiveProject(root);
if (!p.ok) process.exit(2);

const batch = JSON.parse(readFileSync(batchFile, 'utf8')) as import('../../packages/archive/src/store/writer.js').CaptureBatch;
const hold = (reached: string): void => {
  if (reached === point) holdAt(barrier, reached);
};
const result = writer.writeBatch(p.value, batch, { onStep: hold, pause: hold });
process.stdout.write(JSON.stringify(result));
process.exitCode = result.ok ? 0 : 3;
