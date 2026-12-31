import { realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { holdAt } from './barrier.ts';

// One of two processes of two projects that set up the entries of Qwen Code in one settings file at the same time.
// The one named `first` stops in the middle of its first change of the file, until the test releases it.
const [, , home, root, node, entry, barrier, name] = process.argv;
if (home === undefined || root === undefined || node === undefined || entry === undefined || barrier === undefined ||
  name === undefined) process.exit(2);
// Only a scratch home inside the home of the test.
if (dirname(home) !== realpathSync(homedir()) || !basename(home).startsWith('home-')) process.exit(2);

const built = (path: string): string => new URL(`../../packages/archive/dist/${path}.js`, import.meta.url).href;
const entries: typeof import('../../packages/archive/src/install/agent-entries.js') =
  await import(built('install/agent-entries'));
const projects: typeof import('../../packages/archive/src/project.js') = await import(built('project'));
const agents: typeof import('../../packages/archive/src/agents/table.js') = await import(built('agents/table'));

const project = projects.checkActiveProject(root);
if (!project.ok) process.exit(3);
let held = false;

process.stdout.write('ready\n');
const done = entries.setUpEntries(project.value, {
  env: { HOME: home }, source: { node, entry }, noWait: true,
  table: agents.AGENT_TABLE.map(row => ({ ...row, active: row.key === 'claude-code' || row.key === 'qwen-code' })),
  afterParse: () => {
    if (name !== 'first' || held) return;
    held = true;
    holdAt(barrier, name);
  },
});
writeFileSync(join(barrier, `${name}.json`), JSON.stringify(done.ok ? done.value : done.error.code));
