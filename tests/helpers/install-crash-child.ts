import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { ok } from '@internal/contract';

// A child that runs one install step and kills itself right after one point of it. The parent then runs the step again.
// `<point>` stops `createProject` at that point. `purge <point>` stops `purgeData` at that point.
const root = realpathSync(process.cwd());
const [first, second] = process.argv.slice(2);
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-') || first === undefined) process.exit(2);
const purging = first === 'purge';
const point = purging ? second : first;
if (point === undefined) process.exit(2);

const kill = (reachedPoint: string): void => {
  if (reachedPoint === point) process.kill(process.pid, 'SIGKILL');
};

if (purging) {
  const project: typeof import('../../packages/archive/src/project.js') = await import(
    new URL('../../packages/archive/dist/project.js', import.meta.url).href
  );
  const purge: typeof import('../../packages/archive/src/install/purge.js') = await import(
    new URL('../../packages/archive/dist/install/purge.js', import.meta.url).href
  );
  const active = project.checkActiveProject(root);
  if (!active.ok) process.exit(2);
  const result = purge.purgeData(active.value, { reached: kill });
  process.stdout.write(JSON.stringify(result.ok ? 'purged' : result.error.code));
} else {
  const preflight: typeof import('../../packages/archive/src/install/preflight.js') = await import(
    new URL('../../packages/archive/dist/install/preflight.js', import.meta.url).href
  );
  const folder: typeof import('../../packages/archive/src/install/data-folder.js') = await import(
    new URL('../../packages/archive/dist/install/data-folder.js', import.meta.url).href
  );
  const plan = preflight.preflightInit(root, { probe: () => ok(undefined) });
  if (!plan.ok) process.exit(2);
  const result = folder.createProject(plan.value, { reached: kill });
  process.stdout.write(JSON.stringify(result.ok ? 'created' : result.error.code));
}
