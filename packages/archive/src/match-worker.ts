// The body of the regex thread of `forget --match`. It imports only Node modules and uses only syntax that Node can
// strip, so the same file runs from the source tree under Vitest and, after the build, as plain JavaScript.
import { parentPort, workerData } from 'node:worker_threads';

interface Start {
  readonly source: string;
  readonly flags: string;
}

function isStart(value: unknown): value is Start {
  if (typeof value !== 'object' || value === null) return false;
  const { source, flags } = value as Record<string, unknown>;
  return typeof source === 'string' && typeof flags === 'string';
}

/** True if the regex matches any of the texts. A text is only read here, never kept or sent back. */
function answer(regex: RegExp | undefined, message: unknown): { readonly id: number; readonly hit: boolean } | null {
  if (typeof message !== 'object' || message === null) return null;
  const { id, texts } = message as Record<string, unknown>;
  if (regex === undefined || typeof id !== 'number' || !Array.isArray(texts)) return null;
  let hit = false;
  for (const text of texts as readonly unknown[]) {
    if (typeof text !== 'string') return null;
    if (regex.test(text)) {
      hit = true;
      break;
    }
  }
  return { id, hit };
}

if (parentPort !== null && isStart(workerData)) {
  const port = parentPort;
  let regex: RegExp | undefined;
  try {
    regex = new RegExp(workerData.source, workerData.flags);
  } catch {
    regex = undefined;
  }
  port.on('message', (message: unknown) => port.postMessage(answer(regex, message)));
}
