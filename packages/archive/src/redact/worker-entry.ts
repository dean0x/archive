import { parentPort } from 'node:worker_threads';
import { createSpanFinder, MAX_TEXT_CAP, redactWindow, WINDOW_MARGIN_BYTES } from './engine.js';
import type { RedactionWindow } from './engine.js';
import { RUNNER_ONLY_GITLEAKS_RULES } from './rules.js';

function readRequest(message: unknown): readonly [number, RedactionWindow] | undefined {
  if (!Array.isArray(message) || message.length !== 2) return undefined;
  const id: unknown = message[0];
  const input: unknown = message[1];
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || input === null || typeof input !== 'object' ||
      !('cap' in input) || typeof input.cap !== 'number' || !Number.isInteger(input.cap) ||
      input.cap < 0 || input.cap > MAX_TEXT_CAP || !('text' in input) || typeof input.text !== 'string' ||
      input.text.length > input.cap + WINDOW_MARGIN_BYTES || !('truncated' in input) || typeof input.truncated !== 'boolean') {
    return undefined;
  }
  return [id, { text: input.text, cap: input.cap, truncated: input.truncated }];
}

if (parentPort !== null) {
  const port = parentPort;
  const find = createSpanFinder(RUNNER_ONLY_GITLEAKS_RULES);
  port.on('message', (message: unknown) => {
    const request = readRequest(message);
    if (!find.ok || request === undefined) {
      port.postMessage(null);
      return;
    }
    const [id, window] = request;
    const result = redactWindow(window, find.value);
    port.postMessage(result.ok ? [id, result.value] : null);
  });
}
