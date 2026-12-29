import type { SearchParams } from '@internal/contract';
import type { SqlValue } from '../index/db.js';

export interface SearchQuery {
  /** Ends with `LIMIT ? OFFSET ?`. The caller binds those two after `params`. */
  readonly sql: string;
  /** Every user value, in the order of the placeholders. None of them is in `sql`. */
  readonly params: readonly SqlValue[];
  readonly terms: readonly string[];
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;

// The row layout that `engine.ts` reads. `source_uid` and `started_at` serve the fork check.
const SELECT = `SELECT e.session_id, e.seq, e.ts, e.kind, e.agent, e.tool, e.head, e.source_uid, e.text, s.started_at, s.git_branch
FROM events_fts
JOIN events e ON e.id = events_fts.rowid
JOIN sessions s ON s.session_id = e.session_id
WHERE events_fts MATCH ?`;
const ORDER = 'ORDER BY events_fts.rank, e.id LIMIT ? OFFSET ?';

export function searchTerms(query: string): readonly string[] {
  return query.split(/\s+/u).filter(term => term !== '');
}

/** An FTS5 string literal: the quote is doubled, so the term is plain text and never an operator. */
export function ftsLiteral(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/**
 * The search statement of contract 11.2. The terms are ANDed. Every value is a bound parameter. A date-only `until`
 * covers its whole day, so it compares the day part of the event time.
 */
export function buildSearch(params: SearchParams): SearchQuery {
  const terms = searchTerms(params.query);
  const bound: SqlValue[] = [terms.map(ftsLiteral).join(' ')];
  const clauses: string[] = [];
  if (params.since !== undefined) {
    clauses.push('e.ts >= ?');
    bound.push(params.since);
  }
  if (params.until !== undefined) {
    clauses.push(DATE_ONLY.test(params.until) ? 'substr(e.ts, 1, 10) <= ?' : 'e.ts <= ?');
    bound.push(params.until);
  }
  if (params.kinds !== undefined && params.kinds.length > 0) {
    const named = `e.kind IN (${params.kinds.map(() => '?').join(', ')})`;
    // A prompt of another agent can be stored as `system`. Only a session of such an agent, whose id is UUID version
    // 8, gives these rows for `user`, and the caller keeps the prompts among them.
    const prompts = params.kinds.includes('user') && !params.kinds.includes('system');
    clauses.push(prompts ? `(${named} OR (e.kind = 'system' AND substr(e.session_id, 15, 1) = '8'))` : named);
    bound.push(...params.kinds);
  }
  const filter = clauses.map(clause => `\nAND ${clause}`).join('');
  return { sql: `${SELECT}${filter}\n${ORDER}`, params: bound, terms };
}
