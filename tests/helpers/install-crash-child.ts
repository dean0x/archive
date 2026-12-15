import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { ok } from '@internal/contract';

// A child that creates the data folder and kills itself right after one step. The parent then runs `init` again.
const root = realpathSync(process.cwd());
const point = process.argv[2];
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-') || point === undefined) process.exit(2);

const preflight: typeof import('../../packages/archive/src/install/preflight.js') = await import(
  new URL('../../packages/archive/dist/install/preflight.js', import.meta.url).href
);
const folder: typeof import('../../packages/archive/src/install/data-folder.js') = await import(
  new URL('../../packages/archive/dist/install/data-folder.js', import.meta.url).href
);
const plan = preflight.preflightInit(root, { probe: () => ok(undefined) });
if (!plan.ok) process.exit(2);
const result = folder.createProject(plan.value, {
  reached: reachedPoint => {
    if (reachedPoint === point) process.kill(process.pid, 'SIGKILL');
  },
});
process.stdout.write(JSON.stringify(result.ok ? 'created' : result.error.code));
