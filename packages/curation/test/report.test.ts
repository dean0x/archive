import { err, ok } from '@internal/contract';
import type { ArchiveEvent } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import {
  buildShow, buildStatus, formatPromote, formatPurge, formatShow, formatStatus, goneSource, notInstalled, openRunnerLine,
  sumOtherAgents, viewSource,
} from '../src/core/report.js';
import type { SecondSkill, StatusInput, StoredItemInput } from '../src/core/report.js';
import type { ItemId } from '../src/core/schema.js';

const TOKEN = 'token-aaaaaaaaaaaaaaaa';
const AT = Date.UTC(2026, 11, 14, 8, 30, 0);
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

function input(over: Partial<StatusInput> = {}): StatusInput {
  return {
    identity: { enabled: true, generation: 2, revision: 9, purgeDebt: false },
    counts: [{ state: 'active', type: 'lesson', count: 2 }, { state: 'candidate', type: 'pitfall', count: 1 }],
    pending: [],
    goneSources: 0,
    readyForLook: 0,
    notices: { total: 0, shown: [] },
    parked: { total: 0, shown: [] },
    review: { lastReviewMs: null, due: false, next: { kind: 'no-active' }, changedItems: { total: 0, shown: [] } },
    ...over,
  };
}

describe('status report', () => {
  it('counts wishes and puts the four labels in type order', () => {
    const report = buildStatus(input({ counts: [{ state: 'active', type: 'wish', count: 1 }] }));

    expect(report.items.byState.active.wish).toBe(1);
    expect(formatStatus(report)).toContain('active: What you want 1, Decision 0, Trap 0, Way to work 0');
  });
  it('counts items by state and type, with zero for each combination that holds none', () => {
    const report = buildStatus(input());

    expect(report.items.total).toBe(3);
    expect(report.items.byState.active).toEqual({ wish: 0, decision:0, pitfall: 0, lesson: 2 });
    expect(report.items.byState.candidate).toEqual({ wish: 0, decision:0, pitfall: 1, lesson: 0 });
    expect(report.items.byState.retired).toEqual({ wish: 0, decision:0, pitfall: 0, lesson: 0 });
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
      review: { lastReviewMs: AT, due: true, next: { kind: 'due' }, changedItems: { total: 3, shown: ['a-abc123def456', 'b-abc123def456'] } },
    }));

    expect(report).toMatchObject({
      installed: true, enabled: false, generation: 3, revision: 4, purgeIncomplete: true, sourcesGone: 2,
      promotedNotices: { total: 1, paths: ['.claude/skills/a/SKILL.md'] },
      parkedBatches: { total: 1, recent: [{ sessionId: 's', fromSeq: 1, toSeq: 3, code: 'CURATION_TEXT' }] },
      review: { lastReviewMs: AT, due: true, next: { kind: 'due' }, changedItems: { total: 3, ids: ['a-abc123def456', 'b-abc123def456'] } },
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
      review: { lastReviewMs: AT, due: true, next: { kind: 'due' }, changedItems: { total: 3, shown: ['a-abc123def456', 'b-abc123def456'] } },
    })));

    expect(text).toContain('curation: enabled, generation 2, revision 9');
    expect(text).toContain('active: What you want 0, Decision 0, Trap 0, Way to work 2');
    expect(text).toContain('purge incomplete');
    expect(text).toContain('unconfirmed forgets: 1 (run the archive forget again)');
    expect(text).toContain('recorded forgets waiting: 1 (run purge again later)');
    expect(text).toContain('sources gone: 1');
    expect(text).toContain('promoted skills: .claude/skills/a/SKILL.md');
    expect(text).toContain('parked batches: 1');
    expect(text).toContain('last review: 2026-12-14T08:30:00.000Z');
    expect(text).toContain('review due: yes');
    expect(text).toContain('items changed by the last review: 3 (a-abc123def456, b-abc123def456 and 1 more)');
    expect(text).not.toContain(TOKEN);
  });

  it('names a store that was never reviewed, and prints no line for an empty category', () => {
    const text = formatStatus(buildStatus(input()));

    expect(text).toContain('last review: never');
    expect(text).toContain('review due: no');
    expect(text).toContain('items changed by the last review: 0');
    expect(text).not.toContain('purge incomplete');
    expect(text).not.toContain('forgets');
    expect(text).not.toContain('promoted skills');
    expect(text).not.toContain('other agents');
  });

  const otherLines = (waiting: number, overLimit: number, unknownRows: number): readonly string[] =>
    formatStatus({ ...buildStatus(input()), otherAgents: { waiting, overLimit, unknownRows } })
      .split('\n').filter(line => line.includes('other agents'));

  it('names each sort of waiting session of other agents, with a singular for one', () => {
    expect(otherLines(1, 1, 1)).toEqual([
      'older session of other agents: 1 (run archive init to add it)',
      'session of other agents with too many events: 1 (it gets no new rows)',
      'row of other agents that this version cannot read: 1 (a later version can add it)',
    ]);
    expect(otherLines(40, 2, 12)).toEqual([
      'older sessions of other agents: 40 (run archive init to add them)',
      'sessions of other agents with too many events: 2 (they get no new rows)',
      'rows of other agents that this version cannot read: 12 (a later version can add them)',
    ]);
  });

  it('prints no line for a count of 0', () => {
    expect(otherLines(0, 1, 0)).toEqual(['session of other agents with too many events: 1 (it gets no new rows)']);
    expect(otherLines(0, 0, 0)).toEqual([]);
  });

  it('sums the counts of all agents, and keeps nothing when each sum is 0', () => {
    const none = { waiting: 0, overLimit: 0, unknownRows: 0 };

    expect(sumOtherAgents({ codex: { ...none, waiting: 2 }, opencode: { waiting: 3, overLimit: 1, unknownRows: 4 } }))
      .toEqual({ waiting: 5, overLimit: 1, unknownRows: 4 });
    expect(sumOtherAgents({ codex: none })).toBeUndefined();
    expect(sumOtherAgents({})).toBeUndefined();
  });
});

const SESSION = '00000000-0000-4000-8000-000000000001';
const EVENT = { seq: 1, head: HEAD_SHA, text: 'event text that must not reach the report' } as unknown as ArchiveEvent;

function stored(over: Partial<StoredItemInput> = {}): StoredItemInput {
  return {
    id: 'alpha-abc123def456' as ItemId, state: 'active', pinned: true, createdAtMs: AT, activeSinceMs: AT + 1, revision: 3,
    updatedAtMs: AT + 2, lastUsedAtMs: null,
    fields: { type: 'lesson', title: 'A title', line: 'A line', body: 'First line\nSecond line', why: 'A reason' },
    sources: [], ...over,
  };
}

describe('promote report', () => {
  const first = 'promoted a-abc123def456 as .claude/skills/a/SKILL.md';
  const second = '.agents/skills/a/SKILL.md';

  it.each<readonly [SecondSkill, string]>([
    [{ state: 'written', path: second }, `also as ${second}`],
    [{ state: 'kept', path: second }, '.agents/skills/a is not changed: it holds other content'],
    [{ state: 'failed', path: second, code: 'UNTRUSTED_FILE' }, `${second} is not written: UNTRUSTED_FILE`],
  ])('says what became of the second skill file: %o', (copy, line) => {
    const text = formatPromote({
      kind: 'promoted', itemId: 'a-abc123def456', slug: 'a', path: '.claude/skills/a/SKILL.md', text: 'skill text\n',
      second: copy,
    });

    expect(text).toBe([first, line, '', 'skill text\n'].join('\n'));
  });
});

describe('source view', () => {
  it('shows the head commit of an event that the archive holds, and never the event text', () => {
    expect(viewSource(ok(EVENT))).toEqual({ status: 'available', head: HEAD_SHA });
    expect(viewSource(ok({ ...EVENT, head: null }))).toEqual({ status: 'available', head: null });
    expect(JSON.stringify(viewSource(ok(EVENT)))).not.toContain('event text');
  });

  it('shows a deleted source as deleted and a failed read as unavailable with its code only', () => {
    expect(viewSource(ok({ deleted: true }))).toEqual({ status: 'deleted' });
    expect(viewSource(err('LOCK_BUSY'))).toEqual({ status: 'unavailable', code: 'LOCK_BUSY' });
    expect(goneSource).toEqual({ status: 'deleted' });
  });
});

describe('show report', () => {
  const citations = {
    total: 3,
    shown: [
      { citation: `${SESSION}#1`, source: { status: 'available', head: HEAD_SHA } },
      { citation: `${SESSION}#2`, source: { status: 'deleted' } },
    ],
  } as const;

  it('carries the item fields and counts the citations that the listing leaves out', () => {
    const report = buildShow(stored(), citations);

    expect(report.item).toEqual({
      id: 'alpha-abc123def456', state: 'active', type: 'lesson', pinned: true, title: 'A title', line: 'A line',
      body: 'First line\nSecond line', why: 'A reason', revision: 3, createdAtMs: AT, activeSinceMs: AT + 1,
      updatedAtMs: AT + 2, lastUsedAtMs: null, look: 'none', replaces: null, sources: [], contradictionSessions: [],
    });
    expect(report.citations).toEqual(citations.shown);
    expect(report.moreCitations).toBe(1);
  });

  it('formats the fields, each citation with its head commit, and a deleted or unavailable source as such', () => {
    const text = formatShow(buildShow(stored(), {
      total: 4,
      shown: [
        ...citations.shown,
        { citation: `${SESSION}#3`, source: { status: 'available', head: null } },
        { citation: `${SESSION}#4`, source: { status: 'unavailable', code: 'LOCK_BUSY' } },
      ],
    }));

    expect(text).toContain('alpha-abc123def456 (Way to work, active, pinned)');
    expect(text).toContain('title: A title');
    expect(text.split('\n').slice(0, 6)).toEqual([
      'Do: A line', 'When:', '  First line', '  Second line', 'Why: A reason', 'From: 4 citations',
    ]);
    expect(text).toContain('last used: never');
    expect(text).toContain(`${SESSION}#1 head ${HEAD_SHA}`);
    expect(text).toContain(`${SESSION}#2 deleted`);
    expect(text).toContain(`${SESSION}#3 no head commit`);
    expect(text).toContain(`${SESSION}#4 unavailable (LOCK_BUSY)`);
    expect(text).not.toContain('more');
  });

  it('names the citations that the listing leaves out', () => {
    expect(formatShow(buildShow(stored({ pinned: false }), citations))).toContain('and 1 more citation');
    expect(formatShow(buildShow(stored({ pinned: false }), citations))).toContain('(Way to work, active)');
  });
});

describe('stored times outside the date range', () => {
  // A safe integer above 8.64e15 passes the store checks but is not a valid date.
  const FAR = 9_000_000_000_000_000;

  it('prints the number of a time that has no date, and never throws', () => {
    const status = formatStatus(buildStatus(input({
      review: { lastReviewMs: FAR, due: false, next: { kind: 'no-active' }, changedItems: { total: 0, shown: [] } },
    })));
    const show = formatShow(buildShow(stored({ createdAtMs: FAR, lastUsedAtMs: FAR }), { total: 0, shown: [] }));

    expect(status).toContain(`last review: ${FAR}`);
    expect(show).toContain(`created: ${FAR}`);
    expect(show).toContain(`last used: ${FAR}`);
  });
});

describe('purge report', () => {
  const removed = { items: 1, history: 2, graveyard: 0, notices: 1 };

  it('names what the purge removed and says nothing more when no forget waits', () => {
    const text = formatPurge({
      itemId: 'alpha-abc123def456', removed, forgets: { resumedSessions: 0, pending: { total: 0, unconfirmed: 0, sessions: 0 }, blockedBy: null },
    });

    expect(text).toBe('purged alpha-abc123def456: items 1, history 2, graveyard 0, promoted notices kept 1');
  });

  it('reports the forgets that the purge finished and the retry that each waiting forget needs', () => {
    const text = formatPurge({
      itemId: 'alpha-abc123def456', removed,
      forgets: { resumedSessions: 3, pending: { total: 2, unconfirmed: 1, sessions: 2 }, blockedBy: 'LOCK_BUSY' },
    });

    expect(text).toContain('finished forgets: 3 sessions purged');
    expect(text).toContain('unconfirmed forgets: 1 (run the archive forget again)');
    expect(text).toContain('recorded forgets waiting: 1 (run purge again later)');
    expect(text).toContain('a recorded forget is blocked: LOCK_BUSY');
  });
});

describe('the line of init for an open choice', () => {
  const claude = { agent: 'claude-code', title: 'Claude Code', company: 'Anthropic' };
  const codex = { agent: 'codex', title: 'Codex', company: 'OpenAI' };
  const pi = { agent: 'pi', title: 'Pi', company: 'Earendil Works' };

  it.each([
    [[claude, codex], 'Lessons will use the first of Claude Code (Anthropic) or Codex (OpenAI) that is signed in.'],
    [[claude], 'Lessons will use Claude Code (Anthropic) when it is signed in.'],
    [[claude, codex, pi], 'Lessons will use the first of Claude Code (Anthropic), Codex (OpenAI) or Pi (Earendil Works) that is signed in.'],
  ])('names each program with its company, as a fact', (runners, line) => {
    expect(openRunnerLine(runners)).toBe(line);
  });

  it('says nothing with no program', () => {
    expect(openRunnerLine([])).toBeUndefined();
  });
});
