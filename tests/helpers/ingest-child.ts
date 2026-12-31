import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { holdAt } from './barrier.ts';

// Usage: one ingest of the form rows of a spec file (`FormSpec`). It prints its result and how often it opened the source.
//   ingest-child.ts <spec file> crash <step> <count>   It kills itself with SIGKILL before the write step `<step>` of its
//                                                     batch number `<count>`, from 1.
//   ingest-child.ts <spec file> stop <number>          It kills itself with SIGKILL before the chunk `<number>` of its
//                                                     source, from 0.
//   ingest-child.ts <spec file> hold <barrier folder>  At its first chunk it holds until the test releases `read`.
const root = realpathSync(process.cwd());
const [, , specFile, action, first, second] = process.argv;
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-')) process.exit(2);
if (specFile === undefined || first === undefined || !['crash', 'stop', 'hold'].includes(action ?? '')) process.exit(2);

const load = (path: string): Promise<unknown> => import(new URL(path, import.meta.url).href);
const project = await load('../../packages/archive/dist/project.js') as typeof import('../../packages/archive/src/project.js');
const engine = await load('../../packages/archive/dist/redact/engine.js') as typeof import('../../packages/archive/src/redact/engine.js');
const ingest = await load('../../packages/archive/dist/agents/ingest.js') as typeof import('../../packages/archive/src/agents/ingest.js');
const helper = await load('./form-source.ts') as typeof import('./form-source.ts');
const p = project.checkActiveProject(root);
if (!p.ok) process.exit(2);

const spec = JSON.parse(readFileSync(specFile, 'utf8')) as import('./form-source.ts').FormSpec;
let opens = 0;
let held = false;
const source = helper.formSource(spec, {
  onOpen: () => { opens += 1; },
  onNext: chunk => {
    if (action === 'stop' && chunk === Number(first)) process.kill(process.pid, 'SIGKILL');
    if (action !== 'hold' || held) return;
    held = true;
    holdAt(first, 'read');
  },
});
let batches = 0;
const result = await ingest.ingestSession(p.value, source, {
  runner: { redact: (text, cap) => Promise.resolve(engine.redactText(text, cap)), close: () => undefined },
  onStep: step => {
    if (action !== 'crash') return;
    if (step === 'tombstones') batches += 1;
    if (step === first && batches === Number(second)) process.kill(process.pid, 'SIGKILL');
  },
});
process.stdout.write(JSON.stringify({ result, opens }));
process.exitCode = result.ok ? 0 : 3;
