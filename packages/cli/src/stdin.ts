import type { Readable } from 'node:stream';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';

export const STDIN_MAX_BYTES = 64 * 1024;
export const STDIN_TIMEOUT_MS = 1_000;

// Use the Node stream for fd 0. Read at most the byte cap and wait for EOF.
export function readStdin(input: Readable): Promise<Result<string>> {
  return new Promise(resolve => {
    if (input.readableEnded) return resolve(ok(''));
    if (input.destroyed || input.readableEncoding !== null) return resolve(err('IO_ERROR'));

    const bytes = Buffer.allocUnsafe(STDIN_MAX_BYTES);
    let size = 0;
    const timer = setTimeout(onError, STDIN_TIMEOUT_MS);

    function finish(result: Result<string>): void {
      input.pause();
      clearTimeout(timer);
      input.off('data', onData).off('end', onEnd).off('close', onError);
      resolve(result);
    }

    function onError(): void {
      finish(err('IO_ERROR'));
    }

    function onEnd(): void {
      try {
        finish(ok(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))));
      } catch {
        finish(err('BAD_INPUT'));
      }
    }

    function onData(chunk: unknown): void {
      if (!Buffer.isBuffer(chunk) || chunk.length === 0) return onError();
      if (chunk.length > STDIN_MAX_BYTES - size) return finish(err('INPUT_TOO_LARGE'));
      size += chunk.copy(bytes, size);
    }

    // Keep this listener on the one-use stream so a late I/O error cannot escape.
    input.on('error', onError).once('close', onError).once('end', onEnd).on('data', onData);
  });
}
