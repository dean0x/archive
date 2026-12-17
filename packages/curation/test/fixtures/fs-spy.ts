import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { vi } from 'vitest';

/** The file system calls that the shell tests watch. The shell imports these names from `node:fs`. */
export type WatchedCall =
  | 'fsyncSync' | 'linkSync' | 'mkdirSync' | 'openSync' | 'readdirSync' | 'renameSync' | 'unlinkSync';

/**
 * Run `hook` before every call of one file system function, with its arguments, then call the real function.
 * A hook that throws makes the call fail with that error, so a test can script a fault or act at an exact step.
 * `after` sees the arguments and the result of a call that did not throw.
 * The caller restores the spy with `vi.restoreAllMocks()` and `syncBuiltinESMExports()`.
 */
export function hookFs(
  name: WatchedCall, hook: (args: readonly unknown[]) => void, after?: (args: readonly unknown[], result: unknown) => void,
): void {
  const original = fs[name] as (...args: unknown[]) => unknown;
  vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
    hook(args);
    const result = original(...args);
    after?.(args, result);
    return result;
  }) as never);
  syncBuiltinESMExports();
}

/** A system error with a code, as the file system raises it. */
export function systemError(code: string): Error {
  return Object.assign(new Error(`fixture ${code}`), { code });
}
