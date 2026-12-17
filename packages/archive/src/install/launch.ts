import { err, ok } from '@internal/contract';
import type { Doctor, Result } from '@internal/contract';
import type { Lifecycle } from './service.js';

/** Load the lifecycle steps that need the lock, SQLite or the redaction engine. A failed load is a result, never a throw. */
export async function loadLifecycle(): Promise<Result<Lifecycle>> {
  try {
    const { lifecycle } = await import('./service.js');
    return ok(lifecycle);
  } catch {
    return err('INTERNAL');
  }
}

/** The doctor probes the lock, so its module loads at the first call. */
export const doctor: Doctor = async (p) => {
  try {
    const loaded = await import('./doctor.js');
    return loaded.doctor(p);
  } catch {
    return err('INTERNAL');
  }
};
