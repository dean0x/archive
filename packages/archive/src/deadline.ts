import { performance } from 'node:perf_hooks';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';

/** How long a writer of the record waits for the main lock. */
export const LOCK_WAIT_MS = 2_000;
export const CAPTURE_HOLD_MS = 2_000;
export const MAINTENANCE_HOLD_MS = 10_000;

/** The default of an injected sleep. */
export const sleepFor = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export class Deadline {
  private constructor(
    private readonly startMs: number,
    private readonly durationMs: number,
    private readonly clock: () => number,
  ) {}

  static start(durationMs: number, clock = () => performance.now()): Result<Deadline> {
    if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > MAINTENANCE_HOLD_MS) return err('BAD_INPUT');
    try {
      const start = clock();
      return Number.isFinite(start) && start >= 0 ? ok(new Deadline(start, durationMs, clock)) : err('IO_ERROR');
    } catch {
      return err('IO_ERROR');
    }
  }

  expired(): Result<boolean> {
    return this.past(this.durationMs);
  }

  /** True once `ms` of the duration are over. */
  past(ms: number): Result<boolean> {
    try {
      const elapsed = this.clock() - this.startMs;
      return Number.isFinite(elapsed) && elapsed >= 0 ? ok(elapsed >= ms) : err('IO_ERROR');
    } catch {
      return err('IO_ERROR');
    }
  }
}
