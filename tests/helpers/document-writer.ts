import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

// Usage: document-writer.ts <document> <versions>. Another program that writes one document again and again in place,
// in small steps. `<versions>` is a JSON list of its texts, each one longer than the one before. It prints `ready`
// after the first write and stays at the last text until its input ends.

/** The bytes of one step. */
const STEP = 48;
/** The most writes. */
const MAX_WRITES = 10_000;

const [document = '', versions = ''] = process.argv.slice(2);
const texts = JSON.parse(readFileSync(versions, 'utf8')) as string[];
let ended = false;
process.stdin.on('end', () => { ended = true; }).resume();

async function write(text: string): Promise<void> {
  const bytes = Buffer.from(text);
  const fd = openSync(document, 'w');
  try {
    for (let at = 0; at < bytes.length; at += STEP) {
      writeSync(fd, bytes.subarray(at, at + STEP));
      await sleep(1);
    }
  } finally {
    closeSync(fd);
  }
}

for (let count = 0; count < MAX_WRITES && !ended; count += 1) {
  await write(texts[Math.min(Math.floor(count / 2), texts.length - 1)] ?? '');
  if (count === 0) process.stdout.write('ready\n');
  // A rest, so that a reader also meets a whole document.
  await sleep(25);
}
await write(texts.at(-1) ?? '');
