// The one filter for the notice of Node about `node:sqlite`. Every door of the package that loads SQLite for a command
// uses it. This module loads no SQLite itself.
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';

/** Node prints this one notice when `node:sqlite` loads. The notice is no news to the user of a command. */
function isSqliteNotice(warning: unknown, rest: readonly unknown[]): boolean {
  return typeof warning === 'string' && warning.startsWith('SQLite ') && rest[0] === 'ExperimentalWarning';
}

/** The loads that run now. The first one sets the filter and the last one removes it, so loads can overlap. */
let loads = 0;
let unfiltered: typeof process.emitWarning;

function filtered(warning: string | Error, ...rest: unknown[]): void {
  if (!isSqliteNotice(warning, rest)) Reflect.apply(unfiltered, process, [warning, ...rest]);
}

/** Run an import that loads SQLite, with that one notice hidden. A failed load is a result, never a throw. */
export async function quietImport<T>(load: () => Promise<T>): Promise<Result<T>> {
  if (loads === 0) {
    unfiltered = process.emitWarning;
    process.emitWarning = filtered as typeof process.emitWarning;
  }
  loads += 1;
  try {
    return ok(await load());
  } catch {
    return err('INTERNAL');
  } finally {
    loads -= 1;
    if (loads === 0) process.emitWarning = unfiltered;
  }
}
