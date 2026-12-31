import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import { openForeign } from '../sqlite.js';
import type { ForeignRows, SqlRow, SqlValue } from '../sqlite.js';

/**
 * The pages that a reader takes from the database of another agent. Each page opens the database, tests its shape, reads
 * and closes it again. Nothing stays open between two pages.
 */

const MAX_PAGE_ROWS = 500;
/** A value above this size is never loaded. */
const MAX_VALUE_BYTES = 8 * 1024 * 1024;

/**
 * Tables that must be there all together or not at all, each with the columns that the reader uses. The sets of one
 * reader share no table. The names are code, never data.
 */
export type TableSet = Readonly<Record<string, readonly string[]>>;

export interface PageQuery {
  /** With no `LIMIT` below the limit of a page: the page stops the query itself. Order it by a key with an index. */
  readonly sql: string;
  readonly params?: readonly SqlValue[];
}

export interface DatabasePage {
  /** The tables of the sets that are there. */
  readonly tables: ReadonlySet<string>;
  /** At most 500 rows, and no row above `MAX_BATCH_BYTES` in total, except the first. A whole number is a `bigint`. */
  readonly rows: readonly SqlRow[];
  /** True if the query has a further row after these. */
  readonly more: boolean;
}

/**
 * The SQL of two result columns for one column of text. `<as>` is the value, or null for a value that a reader can not
 * take, and `<as>_fault` is then `not_text`, `too_large` or `bad_json`. So one bad row does not stop its page, and a
 * value above 8 MiB is not loaded. `column` and `as` are names in the code, never data.
 */
export function guardedSql(column: string, as: string, kind: 'text' | 'json'): string {
  const json = kind === 'json' ? ` WHEN NOT json_valid(${column}) THEN 'bad_json'` : '';
  const fault = `CASE WHEN typeof(${column}) <> 'text' THEN 'not_text' ` +
    `WHEN octet_length(${column}) > ${MAX_VALUE_BYTES} THEN 'too_large'${json} END`;
  return `${fault} AS ${as}_fault, CASE WHEN (${fault}) IS NULL THEN ${column} END AS ${as}`;
}

/** True if the query gives at least one row, and each such row passes `test`. */
function found(rows: ForeignRows, sql: string, params: readonly SqlValue[], test: (row: SqlRow) => boolean): Result<boolean | undefined> {
  let passed: boolean | undefined;
  const given = rows(sql, params, 1, row => {
    passed = test(row);
    return false;
  });
  return given.ok ? ok(passed) : given;
}

/** True for a set that is there, with plain tables and all their columns. False for a set of which no table is there. */
function hasSet(rows: ForeignRows, set: TableSet): Result<boolean> {
  const tables = Object.entries(set);
  let there = 0;
  for (const [table, columns] of tables) {
    // A view or a virtual table would run the SQL of the other program.
    const plain = found(rows, "SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = ?", [table],
      row => row.type === 'table');
    if (!plain.ok) return plain;
    if (plain.value === undefined) continue;
    if (!plain.value) return err('BAD_INPUT');
    for (const column of columns) {
      // This list leaves out generated columns, which run an expression of the schema.
      const named = found(rows, "SELECT 1 FROM pragma_table_info(?, 'main') WHERE name = ?", [table, column], () => true);
      if (!named.ok) return named;
      if (named.value === undefined) return err('BAD_INPUT');
    }
    there += 1;
  }
  return there === 0 || there === tables.length ? ok(there > 0) : err('BAD_INPUT');
}

function presentTables(rows: ForeignRows, sets: readonly TableSet[]): Result<ReadonlySet<string>> {
  const present = new Set<string>();
  for (const set of sets) {
    const there = hasSet(rows, set);
    if (!there.ok) return there;
    if (there.value) for (const table of Object.keys(set)) present.add(table);
  }
  return ok(present);
}

function rowBytes(row: SqlRow): number {
  let bytes = 0;
  for (const value of Object.values(row)) {
    if (typeof value === 'string') bytes += Buffer.byteLength(value);
    else bytes += value instanceof Uint8Array ? value.byteLength : 8;
  }
  return bytes;
}

function pageOf(rows: ForeignRows, asked: PageQuery): Result<Pick<DatabasePage, 'rows' | 'more'>> {
  const page: SqlRow[] = [];
  let bytes = 0;
  let more = false;
  // One row more than a page holds shows that the query has more.
  const given = rows(asked.sql, asked.params ?? [], MAX_PAGE_ROWS + 1, row => {
    bytes += rowBytes(row);
    more = page.length === MAX_PAGE_ROWS || (page.length > 0 && bytes > MAX_BATCH_BYTES);
    if (!more) page.push(row);
    return !more;
  });
  return given.ok ? ok({ rows: page, more }) : given;
}

/**
 * One page of a database of another agent. `query` gets the tables that are there, and it gives the query of the page,
 * or undefined for a page with no rows. A set of which only a part is there, a view or a virtual table in the place of a
 * table, or a missing column gives `BAD_INPUT`. Any other fault is one of `openForeign`.
 */
export function readDatabasePage(
  path: string, sets: readonly TableSet[], query: (tables: ReadonlySet<string>) => PageQuery | undefined,
): Result<DatabasePage> {
  const opened = openForeign(path);
  if (!opened.ok) return opened;
  try {
    return opened.value.read<DatabasePage>(rows => {
      const tables = presentTables(rows, sets);
      if (!tables.ok) return tables;
      const asked = query(tables.value);
      if (asked === undefined) return ok({ tables: tables.value, rows: [], more: false });
      const page = pageOf(rows, asked);
      return page.ok ? ok({ tables: tables.value, ...page.value }) : page;
    });
  } finally {
    // The page is tested, and a close of a database that was only read changes no file.
    opened.value.close();
  }
}
