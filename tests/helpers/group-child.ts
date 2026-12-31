import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';

// Usage: group-child.ts <Codex home> <step> <count>. One scan of the installed project in the current folder, with the
// sessions of Codex. It kills itself with SIGKILL before the write step `<step>` number `<count>`, from 1, over all
// sessions. Run `npm run build` first.
const root = realpathSync(process.cwd());
const [, , codexHome, step, count] = process.argv;
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-')) process.exit(2);
if (codexHome === undefined || step === undefined || count === undefined) process.exit(2);

const load = (path: string): Promise<unknown> => import(new URL(path, import.meta.url).href);
const project = await load('../../packages/archive/dist/project.js') as typeof import('../../packages/archive/src/project.js');
const engine = await load('../../packages/archive/dist/redact/engine.js') as typeof import('../../packages/archive/src/redact/engine.js');
const scan = await load('../../packages/archive/dist/agents/scan.js') as typeof import('../../packages/archive/src/agents/scan.js');
const table = await load('../../packages/archive/dist/agents/table.js') as typeof import('../../packages/archive/src/agents/table.js');
const p = project.checkActiveProject(root);
if (!p.ok) process.exit(2);

let seen = 0;
const result = await scan.scanAgents(p.value, {
  env: { HOME: homedir(), CODEX_HOME: codexHome },
  runner: () => ({ redact: (text, cap) => Promise.resolve(engine.redactText(text, cap)), close: () => undefined }),
  table: table.AGENT_TABLE.map(({ proof: _, ...row }) => ({ ...row, active: row.key === 'claude-code' || row.key === 'codex' })),
  onStep: reached => {
    if (reached === step && ++seen === Number(count)) process.kill(process.pid, 'SIGKILL');
  },
});
process.stdout.write(result.ok ? 'ok' : result.error.code);
