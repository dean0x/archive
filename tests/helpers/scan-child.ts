import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { holdAt, pauseAt } from './barrier.ts';

// Usage: one worker of the installed project in the current folder, with the sessions of other agents.
//   scan-child.ts <barrier folder> <mode>
// `between`: after its first batch and outside each lock, it holds until the test releases `between`.
// `ask`, `write`: in its second batch, before (`ask`) or after (`write`) that batch asks for consent, it pauses for a
//   fixed time and holds the main lock.
// `stuck`: in its second batch, after it asked, it holds the main lock until the test releases `write`.
// It prints the code of its result. Run `npm run build` first.
const PAUSE_MS = 700;
const root = realpathSync(process.cwd());
const [, , barrier, mode] = process.argv;
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-')) process.exit(2);
if (barrier === undefined || !['between', 'ask', 'write', 'stuck'].includes(mode ?? '')) process.exit(2);

const load = (path: string): Promise<unknown> => import(new URL(path, import.meta.url).href);
const worker = await load('../../packages/archive/dist/capture/worker.js') as typeof import('../../packages/archive/src/capture/worker.js');
const engine = await load('../../packages/archive/dist/redact/engine.js') as typeof import('../../packages/archive/src/redact/engine.js');

let batches = 0;
let published = false;
let held = false;
const once = (hold: () => void): void => {
  if (held) return;
  held = true;
  hold();
};
const result = await worker.runCaptureWorker(process.env, {
  runner: {
    redact: (text, cap) => {
      if (mode === 'between' && published) once(() => holdAt(barrier, 'between'));
      return Promise.resolve(engine.redactText(text, cap));
    },
    close: () => undefined,
  },
  onStep: step => {
    if (step === 'tombstones') batches += 1;
    if (batches !== 2) return;
    if (mode === 'ask' && step === 'generation') once(() => pauseAt(barrier, 'write', PAUSE_MS));
    if (mode === 'write' && step === 'append') once(() => pauseAt(barrier, 'write', PAUSE_MS));
    if (mode === 'stuck' && step === 'append') once(() => holdAt(barrier, 'write'));
  },
  pause: point => {
    if (point === 'published') published = true;
  },
});
process.stdout.write(result.ok ? 'ok' : result.error.code);
