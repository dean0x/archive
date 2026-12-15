import { PassThrough, Readable } from 'node:stream';
import { err, ok } from '@internal/contract';
import { expect, it, vi } from 'vitest';
import { readStdin, STDIN_MAX_BYTES, STDIN_TIMEOUT_MS } from '../src/stdin.js';

it('reads through EOF and decodes a split UTF-8 character once', async () => {
  const bytes = Buffer.from('aé');
  const stream = Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]);
  expect(await readStdin(stream)).toEqual(ok('aé'));
});

it('accepts exactly the byte cap', async () => {
  const input = 'é'.repeat(STDIN_MAX_BYTES / 2);
  expect(await readStdin(Readable.from([Buffer.from(input)]))).toEqual(ok(input));
});

it('refuses a byte past the cap without waiting for EOF', async () => {
  const stream = new PassThrough();
  const read = readStdin(stream);
  stream.write(Buffer.alloc(STDIN_MAX_BYTES + 1));
  expect(await read).toEqual(err('INPUT_TOO_LARGE'));
});

it('refuses invalid UTF-8', async () => {
  expect(await readStdin(Readable.from([Buffer.of(0xff)]))).toEqual(err('BAD_INPUT'));
});

it('does not return partial data when the input stream fails', async () => {
  const stream = new PassThrough();
  const read = readStdin(stream);
  stream.write('partial');
  stream.destroy(new Error('private detail'));
  expect(await read).toEqual(err('IO_ERROR'));
});

it('stops an input stream that never ends', async () => {
  vi.useFakeTimers();
  try {
    const read = readStdin(new PassThrough());
    await vi.advanceTimersByTimeAsync(STDIN_TIMEOUT_MS);
    expect(await read).toEqual(err('IO_ERROR'));
  } finally {
    vi.useRealTimers();
  }
});
