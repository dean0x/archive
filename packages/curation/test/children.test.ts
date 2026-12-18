import { err, ok } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { curationErr } from '../src/core/errors.js';
import type { ShellResult } from '../src/core/errors.js';
import { RELEASE_POLL_MS, RELEASE_WAIT_MS, createReleaseWait } from '../src/shell/children.js';
import type { ClaimInfo } from '../src/shell/store.js';

const OWNER: ClaimInfo = { generation: 1, pid: 4242, claimedMs: 1_000, heartbeatMs: 1_000 };
const OTHER: ClaimInfo = { generation: 1, pid: 5151, claimedMs: 2_000, heartbeatMs: 2_000 };

/** A claim that a script ends after a number of reads, with a clock that only a pause moves. */
function scene(script: (read: number) => ShellResult<ClaimInfo | null>) {
  let now = 0;
  const pauses: number[] = [];
  let reads = 0;
  return {
    pauses,
    reads: () => reads,
    current: (): ShellResult<ClaimInfo | null> => {
      reads += 1;
      return script(reads);
    },
    options: {
      clock: () => now,
      pause: (ms: number) => { pauses.push(ms); now += ms; },
    },
  };
}

describe('the child control that waits for the claim to be released', () => {
  // TP-95
  it('returns ok at once, with no pause, when the claim is already released', () => {
    const run = scene(() => ok(null));

    expect(createReleaseWait(run.options).stopOwned(OWNER, run.current)).toEqual(ok(undefined));
    expect(run.pauses).toEqual([]);
    expect(run.reads()).toBe(1);
  });

  // TP-95
  it('waits in short steps until the worker releases the claim', () => {
    const run = scene(read => ok(read < 4 ? OWNER : null));

    expect(createReleaseWait(run.options).stopOwned(OWNER, run.current)).toEqual(ok(undefined));
    expect(run.pauses).toEqual([RELEASE_POLL_MS, RELEASE_POLL_MS, RELEASE_POLL_MS]);
  });

  it('returns ok when another owner holds the claim, because the child of the first owner is gone', () => {
    const run = scene(read => ok(read < 2 ? OWNER : OTHER));

    expect(createReleaseWait(run.options).stopOwned(OWNER, run.current)).toEqual(ok(undefined));
  });

  // TP-95
  it('gives up with CURATION_CLAIM_HELD at its bound and waits no longer than the bound', () => {
    const run = scene(() => ok(OWNER));

    const result = createReleaseWait({ ...run.options, waitMs: 500 }).stopOwned(OWNER, run.current);

    expect(result).toEqual(curationErr('CURATION_CLAIM_HELD'));
    expect(run.pauses.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(500);
    expect(run.reads()).toBeLessThanOrEqual(500 / RELEASE_POLL_MS + 1);
  });

  it('ends after a fixed number of reads even when the clock never moves', () => {
    const run = scene(() => ok(OWNER));

    const result = createReleaseWait({ clock: () => 0, pause: () => undefined, waitMs: 500 }).stopOwned(OWNER, run.current);

    expect(result).toEqual(curationErr('CURATION_CLAIM_HELD'));
    expect(run.reads()).toBe(500 / RELEASE_POLL_MS + 1);
  });

  it('returns the error of a read of the claim, because it cannot tell whether the child ended', () => {
    const run = scene(() => err('LOCK_BUSY'));

    expect(createReleaseWait(run.options).stopOwned(OWNER, run.current)).toEqual(err('LOCK_BUSY'));
    expect(run.pauses).toEqual([]);
  });

  it('has a default bound of fifteen seconds, which covers the stop of a child and its forced stop', () => {
    expect(RELEASE_WAIT_MS).toBe(15_000);
  });
});
