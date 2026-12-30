import type { SearchParams } from '@internal/contract';
import type { SqlValue } from '../index/db.js';

export interface SearchStatement {
  /** Ordered by rank, then event id, and ends with `LIMIT ? OFFSET ?`. The caller binds those two after `params`. */
  readonly sql: string;
  /** Every user value, in the order of the placeholders. None of them is in `sql`. */
  readonly params: readonly SqlValue[];
}

export interface SearchQuery extends SearchStatement {
  /**
   * For the kind `user` without `system`: the `system` rows of sessions of other agents, where prompts of the user can
   * be. A statement of its own has pages of its own, so that these rows take none from the named kinds.
   */
  readonly prompts?: SearchStatement;
  readonly terms: readonly string[];
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;

// The row layout that `engine.ts` reads. `source_uid` and `started_at` serve the fork check, `rank` and `id` the order.
const SELECT = `SELECT e.id, events_fts.rank AS rank, e.session_id, e.seq, e.ts, e.kind, e.agent, e.tool, e.head, e.source_uid,
e.text, s.started_at, s.git_branch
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
  const statement = (kind: string | undefined, values: readonly SqlValue[] = []): SearchStatement => {
    const filter = [...clauses, ...(kind === undefined ? [] : [kind])].map(clause => `\nAND ${clause}`).join('');
    return { sql: `${SELECT}${filter}\n${ORDER}`, params: [...bound, ...values] };
  };
  const { kinds = [] } = params;
  if (kinds.length === 0) return { ...statement(undefined), terms };
  const named = statement(`e.kind IN (${kinds.map(() => '?').join(', ')})`, kinds);
  if (!kinds.includes('user') || kinds.includes('system')) return { ...named, terms };
  // A prompt of another agent can be stored as `system`. Only a session of such an agent, whose id is UUID version 8,
  // gives these rows for `user`, and the caller keeps the prompts among them.
  return { ...named, prompts: statement("e.kind = 'system' AND substr(e.session_id, 15, 1) = '8'"), terms };
}
