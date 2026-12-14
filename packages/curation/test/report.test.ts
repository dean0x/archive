import { describe, expect, it } from 'vitest';
import { buildStatus, formatStatus, notInstalled } from '../src/core/report.js';
import type { StatusInput } from '../src/core/report.js';

const TOKEN = 'token-aaaaaaaaaaaaaaaa';
const AT = Date.UTC(2026, 11, 14, 8, 30, 0);

function input(over: Partial<StatusInput> = {}): StatusInput {
  return {
    identity: { enabled: true, generation: 2, revision: 9, purgeDebt: false },
    counts: [{ state: 'active', type: 'lesson', count: 2 }, { state: 'candidate', type: 'pitfall', count: 1 }],
    pending: [],
    goneSources: 0,
    notices: { total: 0, shown: [] },
    parked: { total: 0, shown: [] },
    review: { lastReviewMs: null, due: false },
    ...over,
  };
}

describe('status report', () => {
  it('counts items by state and type, with zero for each combination that holds none', () => {
    const report = buildStatus(input());

    expect(report.items.total).toBe(3);
    expect(report.items.byState.active).toEqual({ decision: 0, pitfall: 0, lesson: 2 });
    expect(report.items.byState.candidate).toEqual({ decision: 0, pitfall: 1, lesson: 0 });
    expect(report.items.byState.retired).toEqual({ decision: 0, pitfall: 0, lesson: 0 });
  });

  it('groups pending rows by token and counts the forgets that have no confirmed outcome', () => {
    const report = buildStatus(input({
      pending: [
        { token: TOKEN, confirmed: false }, { token: TOKEN, confirmed: false },
        { token: 'token-bbbbbbbbbbbbbbbb', confirmed: true },
      ],
    }));

    expect(report.pendingForgets).toEqual({ total: 2, unconfirmed: 1, sessions: 3 });
  });

  it('reports purge debt as purge incomplete and carries notices, parked batches and the review state', () => {
    const report = buildStatus(input({
      identity: { enabled: false, generation: 3, revision: 4, purgeDebt: true },
      goneSources: 2,
      notices: { total: 1, shown: ['.claude/skills/a/SKILL.md'] },
      parked: { total: 1, shown: [{ sessionId: 's', fromSeq: 1, toSeq: 3, code: 'CURATION_TEXT' }] },
      review: { lastReviewMs: AT, due: true },
    }));

    expect(report).toMatchObject({
      installed: true, enabled: false, generation: 3, revision: 4, purgeIncomplete: true, sourcesGone: 2,
      promotedNotices: { total: 1, paths: ['.claude/skills/a/SKILL.md'] },
      parkedBatches: { total: 1, recent: [{ sessionId: 's', fromSeq: 1, toSeq: 3, code: 'CURATION_TEXT' }] },
      review: { lastReviewMs: AT, due: true },
    });
  });

  it('formats an absent store as not installed', () => {
    expect(notInstalled).toEqual({ installed: false });
    expect(formatStatus(notInstalled)).toBe('curation: not installed');
  });

  it('formats the lines of a store, and names a retry for each kind of pending forget', () => {
    const text = formatStatus(buildStatus(input({
      identity: { enabled: true, generation: 2, revision: 9, purgeDebt: true },
      pending: [{ token: TOKEN, confirmed: false }, { token: 'token-bbbbbbbbbbbbbbbb', confirmed: true }],
      goneSources: 1,
      notices: { total: 1, shown: ['.claude/skills/a/SKILL.md'] },
      parked: { total: 1, shown: [{ sessionId: 's', fromSeq: 1, toSeq: 3, code: 'CURATION_TEXT' }] },
      review: { lastReviewMs: AT, due: true },
    })));

    expect(text).toContain('curation: enabled, generation 2, revision 9');
    expect(text).toContain('active: decision 0, pitfall 0, lesson 2');
    expect(text).toContain('purge incomplete');
    expect(text).toContain('unconfirmed forgets: 1 (run the archive forget again)');
    expect(text).toContain('recorded forgets waiting: 1 (run purge again later)');
    expect(text).toContain('sources gone: 1');
    expect(text).toContain('promoted skills: .claude/skills/a/SKILL.md');
    expect(text).toContain('parked batches: 1');
    expect(text).toContain('last review: 2026-12-14T08:30:00.000Z');
    expect(text).toContain('review due: yes');
    expect(text).not.toContain(TOKEN);
  });

  it('names a store that was never reviewed, and prints no line for an empty category', () => {
    const text = formatStatus(buildStatus(input()));

    expect(text).toContain('last review: never');
    expect(text).toContain('review due: no');
    expect(text).not.toContain('purge incomplete');
    expect(text).not.toContain('forgets');
    expect(text).not.toContain('promoted skills');
  });
});
