import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import type { HookHandler } from '@internal/contract';
import { createCaptureHandler } from '../../../archive/src/handlers.js';

const mode = process.env.QA_HOOK_MODE;
const root = process.env[NAMES.claudeProjectDirEnv];
const trace = (name: string, value: string): void => {
  if (root !== undefined) appendFileSync(join(root, name), `${value}\n`);
};

if (mode === 'compose') {
  process.stdout.write = new Proxy(process.stdout.write, {
    apply(write, receiver, args: unknown[]) {
      trace('fixture-stdout', JSON.stringify(args[0]));
      return Reflect.apply(write, receiver, args);
    },
  });
}

if (mode === 'hang') {
  // Delay only the per-handler timers so the real watchdog must stop the process.
  globalThis.setTimeout = new Proxy(setTimeout, {
    apply(schedule, receiver, args: unknown[]) {
      return Reflect.apply(schedule, receiver, args[1] === 100 ? [args[0], 2_000, ...args.slice(2)] : args);
    },
  });
}

// The capture handler with an item write that never ends, as a disk that stalls in its write or its sync.
const stalledCapture = createCaptureHandler({
  env: process.env, entry: process.argv[1], enqueue: () => new Promise<never>(() => undefined),
});

const archive: HookHandler = (event, payload, project, budget) => {
  if (mode === 'stall') return stalledCapture(event, payload, project, budget);
  trace('fixture-handlers', NAMES.archiveDir);
  return ok(mode === 'compose' ? { additionalContext: 'first' } : {});
};

const curation: HookHandler = () => {
  trace('fixture-handlers', NAMES.curationDir);
  if (mode === 'throw') throw new Error('fixture handler failed');
  if (mode === 'hang') return new Promise(() => undefined) as unknown as ReturnType<HookHandler>;
  return ok(mode === 'stall' ? {} : { additionalContext: 'second' });
};

export const registry = [
  { name: NAMES.archiveDir, handlers: [archive] },
  { name: NAMES.curationDir, handlers: [curation] },
] as const;
