// The body of the regex worker thread. It imports only Node modules and uses only syntax that Node can
// strip, so the same file runs from the source tree under Vitest and, after the build, as plain JavaScript.
import { MessagePort, workerData } from 'node:worker_threads';

interface WorkerStart {
  readonly signal: Int32Array;
  readonly port: MessagePort;
  readonly source: string;
  readonly flags: string;
}

function isStart(value: unknown): value is WorkerStart {
  if (typeof value !== 'object' || value === null) return false;
  const { signal, port, source, flags } = value as Record<string, unknown>;
  return signal instanceof Int32Array && port instanceof MessagePort && typeof source === 'string' && typeof flags === 'string';
}

function isBatch(value: unknown): value is { readonly texts: readonly string[] } {
  if (typeof value !== 'object' || value === null) return false;
  const { texts } = value as Record<string, unknown>;
  return Array.isArray(texts) && texts.every(text => typeof text === 'string');
}

/** The indexes of the texts that the regex matches. A text is only read here, never kept. */
function answer(regex: RegExp | undefined, message: unknown): { readonly hits: readonly number[] } | { readonly error: true } {
  if (regex === undefined || !isBatch(message)) return { error: true };
  const hits: number[] = [];
  message.texts.forEach((text, index) => {
    if (regex.test(text)) hits.push(index);
  });
  return { hits };
}

if (isStart(workerData)) {
  const { signal, port, source, flags } = workerData;
  let regex: RegExp | undefined;
  try {
    regex = new RegExp(source, flags);
  } catch {
    regex = undefined;
  }
  port.on('message', (message: unknown) => {
    port.postMessage(answer(regex, message));
    // The caller waits on this word. The reply is posted first, so it is readable when the word changes.
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  });
}
