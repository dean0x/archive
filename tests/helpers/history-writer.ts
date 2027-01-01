import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

// Usage: history-writer.ts <history> <text>. Another program that adds the bytes of the file `<text>` to the file
// `<history>` in small steps. It prints `ready` after the first step, and it writes all of it before it ends.

/** The bytes of one step. */
const STEP = 24;
/** The rest between two steps. It is shorter after the input ended. */
const REST_MS = 15;

const [history = '', text = ''] = process.argv.slice(2);
const bytes = readFileSync(text);
let ended = false;
process.stdin.on('end', () => { ended = true; }).resume();

for (let at = 0; at < bytes.length; at += STEP) {
  appendFileSync(history, bytes.subarray(at, at + STEP));
  if (at === 0) process.stdout.write('ready\n');
  if (!ended) await sleep(REST_MS);
}
