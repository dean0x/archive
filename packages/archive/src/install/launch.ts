import { err, ok } from '@internal/contract';
import type { Doctor, Result } from '@internal/contract';
import { quietImport } from '../quiet-load.js';
import type { Lifecycle } from './service.js';

/** Load the lifecycle steps that need the lock, SQLite or the redaction engine. A failed load is a result, never a throw. */
export async function loadLifecycle(): Promise<Result<Lifecycle>> {
  const loaded = await quietImport(() => import('./service.js'));
  return loaded.ok ? ok(loaded.value.lifecycle) : loaded;
}

/** The doctor probes the lock, so its module loads at the first call. */
export const doctor: Doctor = async (p) => {
  const loaded = await quietImport(() => import('./doctor.js'));
  if (!loaded.ok) return loaded;
  try {
    return loaded.value.doctor(p);
  } catch {
    return err('INTERNAL');
  }
};
