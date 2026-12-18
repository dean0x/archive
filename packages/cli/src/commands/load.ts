import { ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import type { Registration } from '../registry.js';

/**
 * Load the parts of each registered module that its synchronous steps need. A command awaits this before it takes
 * the install lock or writes anything, so a failed load leaves the tree as it was. The first failure stops the run.
 */
export async function loadRegistrations(registry: readonly Registration[]): Promise<Result<void>> {
  for (const registration of registry) {
    const loaded = await registration.load?.();
    if (loaded !== undefined && !loaded.ok) return loaded;
  }
  return ok(undefined);
}
