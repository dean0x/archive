import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';

type Engine = typeof import('./recall/engine.js');

/** Node prints this one notice when `node:sqlite` loads. The notice is no news to the user of a recall command. */
function isSqliteNotice(warning: unknown, rest: readonly unknown[]): boolean {
  return typeof warning === 'string' && warning.startsWith('SQLite ') && rest[0] === 'ExperimentalWarning';
}

async function importEngine(): Promise<Result<Engine>> {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!isSqliteNotice(warning, rest)) Reflect.apply(emit, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  try {
    return ok(await import('./recall/engine.js'));
  } catch {
    return err('INTERNAL');
  } finally {
    process.emitWarning = emit;
  }
}

// One load per process, so that the notice filter is set once and put back once.
let engine: Promise<Result<Engine>> | undefined;

/**
 * The recall engine loads at the first call, so a hook process never loads SQLite or the index (contract 9.5). A
 * failed load is a result, never a throw.
 */
function loadEngine(): Promise<Result<Engine>> {
  engine ??= importEngine();
  return engine;
}

export async function searchRecall(p: ProjectRef, input: unknown): Promise<Result<string>> {
  const loaded = await loadEngine();
  return loaded.ok ? loaded.value.search(p, input) : loaded;
}

export async function showRecall(p: ProjectRef, input: unknown): Promise<Result<string>> {
  const loaded = await loadEngine();
  return loaded.ok ? loaded.value.show(p, input) : loaded;
}
