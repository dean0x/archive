import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { buildSearch, ftsLiteral, searchTerms } from '../src/recall/query.js';

it('splits the query into terms at any white space', () => {
  expect(searchTerms('  alpha   beta\tgamma\n')).toEqual(['alpha', 'beta', 'gamma']);
});

it('writes each term as an FTS5 string literal with the quote doubled', () => {
  expect(ftsLiteral('plain')).toBe('"plain"');
  expect(ftsLiteral('say"hi')).toBe('"say""hi"');
});

it('joins the terms into one match expression and keeps every user value out of the statement text', () => {
  const query = buildSearch({
    query: 'zzfirst OR zzsecond', limit: 5, since: '2026-01-02', until: '2026-03-04', kinds: ['tool_use', 'user'],
  });
  expect(query.terms).toEqual(['zzfirst', 'OR', 'zzsecond']);
  expect(query.params[0]).toBe('"zzfirst" "OR" "zzsecond"');
  for (const value of ['zzfirst', 'zzsecond', '2026', 'tool_use', 'user']) expect(query.sql).not.toContain(value);
  expect(query.params).toEqual(['"zzfirst" "OR" "zzsecond"', '2026-01-02', '2026-03-04', 'tool_use', 'user']);
  expect(query.sql.match(/\?/gu)).toHaveLength(query.params.length + 2);
});

it('compares a date-only bound by the day and a full time bound by the instant', () => {
  const day = buildSearch({ query: 'a', limit: 5, until: '2026-03-04' });
  const instant = buildSearch({ query: 'a', limit: 5, until: '2026-03-04T10:00:00Z' });
  expect(day.sql).toContain('substr(e.ts, 1, 10) <= ?');
  expect(instant.sql).toContain('e.ts <= ?');
  expect(instant.sql).not.toContain('substr');
});

it('applies no kind filter when the list is empty', () => {
  expect(buildSearch({ query: 'a', limit: 5, kinds: [] }).sql).not.toContain(' IN (');
  expect(buildSearch({ query: 'a', limit: 5, kinds: ['user'] }).sql).toContain('e.kind IN (?)');
});

/** A small FTS5 table: the real engine decides what a literal term matches. */
function matches(term: string, docs: readonly string[]): string[] {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE VIRTUAL TABLE docs USING fts5(text, tokenize = 'unicode61 remove_diacritics 2')");
    const insert = db.prepare('INSERT INTO docs (text) VALUES (?)');
    for (const doc of docs) insert.run(doc);
    return db.prepare('SELECT text FROM docs WHERE docs MATCH ? ORDER BY rowid').all(ftsLiteral(term)).map(row => String(row['text']));
  } finally {
    db.close();
  }
}

it.each([
  ['alpha*', ['alphabet soup', 'alpha beta'], ['alpha beta']],
  ['-beta', ['alpha only', 'beta here'], ['beta here']],
  ['text:alpha', ['alpha only', 'text alpha'], ['text alpha']],
  ['NEAR(alpha', ['alpha near', 'near alpha'], ['near alpha']],
  ['a"b', ['a b', 'ab'], ['a b']],
])('treats the term %j as plain text and never as an operator', (term, docs, expected) => {
  expect(matches(term, docs)).toEqual(expected);
});

it('takes a system row for the kind user only from a session of another agent', () => {
  const user = buildSearch({ query: 'a', limit: 5, kinds: ['user'] });
  expect([user.sql.includes('substr(e.session_id'), user.params]).toEqual([false, ['"a"', 'user']]);
  expect(user.prompts?.sql).toContain("\nAND e.kind = 'system' AND substr(e.session_id, 15, 1) = '8'\n");
  expect(user.prompts?.params).toEqual(['"a"']);

  // With `system` asked too, or `user` not asked, the named kinds are the whole condition, in one statement.
  for (const kinds of [['user', 'system'], ['system'], ['assistant']] as const) {
    const query = buildSearch({ query: 'a', limit: 5, kinds: [...kinds] });
    expect([query.sql.includes('substr(e.session_id'), query.prompts]).toEqual([false, undefined]);
  }
});
