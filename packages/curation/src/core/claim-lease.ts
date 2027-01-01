import { within } from './schedule.js';

/** A heartbeat this old, or older, belongs to a dead owner. */
export const CLAIM_STALE_MS = 900_000;

/** A claim of an older install generation is revoked, whatever its heartbeat says. */
export function claimIsLive(
  claim: { readonly generation: number; readonly heartbeatMs: number }, generation: number, nowMs: number,
): boolean {
  return claim.generation === generation && within(nowMs, claim.heartbeatMs, CLAIM_STALE_MS);
}
