import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import { openForeign } from '../sqlite.js';
import type { ForeignRows, SqlRow, SqlValue } from '../sqlite.js';

/** A row and a value of a page, for a reader: only this module uses the wrapper. */
export type { SqlRow, SqlValue };

/**
 * The pages that a reader takes from the database of another agent. Each page opens the database, tests its shape, reads
 * and closes it again. Nothing stays open between two pages.
 */

const MAX_PAGE_ROWS = 500;
/** The most rows of a page that asks for more than `MAX_PAGE_ROWS`. */
const MAX_LIST_ROWS = 200_000;
/** A value above this size is never loaded. */
const MAX_VALUE_BYTES = 8 * 1024 * 1024;

/** The columns of one table that the reader uses: those that must be there, and those that an older layout lacks. */
export type TableColumns = readonly string[] | { readonly columns: readonly string[]; readonly optional: readonly string[] };

/**
 * Tables that must be there all together or not at all, each with its columns. The sets of one reader share no table.
 * The names are code, never data.
 */
export type TableSet = Readonly<Record<string, TableColumns>>;

export interface PageQuery {
  /** With no `LIMIT` below the limit of a page: the page stops the query itself. Order it by a key with an index. */
  readonly sql: string;
  readonly params?: readonly SqlValue[];
  /** The most rows of this page, at most 200,000. Without it, 500. For a query that needs all its rows in one read. */
  readonly most?: number;
}

export interface DatabasePage {
  /** The tables of the sets that are there. */
  readonly tables: ReadonlySet<string>;
  /** The optional columns that are there, each as `<table>.<column>`. A generated column does not count. */
  readonly columns: ReadonlySet<string>;
  /** At most the rows of the query, and no row above `MAX_BATCH_BYTES` in total, except the first. A whole number is a `bigint`. */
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

/** True for a column that is there and holds stored values. */
function hasColumn(rows: ForeignRows, table: string, column: string): Result<boolean> {
  // This list leaves out generated columns, which run an expression of the schema.
  const named = found(rows, "SELECT 1 FROM pragma_table_info(?, 'main') WHERE name = ?", [table, column], () => true);
  return named.ok ? ok(named.value !== undefined) : named;
}

/** Test the columns of one plain table, and add its optional ones that are there to `optional`. */
function testColumns(rows: ForeignRows, table: string, asked: TableColumns, optional: Set<string>): Result<void> {
  const { columns, optional: others } = 'columns' in asked ? asked : { columns: asked, optional: [] };
  for (const column of columns) {
    const there = hasColumn(rows, table, column);
    if (!there.ok) return there;
    if (!there.value) return err('BAD_INPUT');
  }
  for (const column of others) {
    const there = hasColumn(rows, table, column);
    if (!there.ok) return there;
    if (there.value) optional.add(`${table}.${column}`);
  }
  return ok(undefined);
}

/** True for a set that is there, with plain tables and all their columns. False for a set of which no table is there. */
function hasSet(rows: ForeignRows, set: TableSet, optional: Set<string>): Result<boolean> {
  const tables = Object.entries(set);
  let there = 0;
  for (const [table, columns] of tables) {
    // A view or a virtual table would run the SQL of the other program.
    const plain = found(rows, "SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = ?", [table],
      row => row.type === 'table');
    if (!plain.ok) return plain;
    if (plain.value === undefined) continue;
    if (!plain.value) return err('BAD_INPUT');
    const tested = testColumns(rows, table, columns, optional);
    if (!tested.ok) return tested;
    there += 1;
  }
  return there === 0 || there === tables.length ? ok(there > 0) : err('BAD_INPUT');
}

function shapeOf(rows: ForeignRows, sets: readonly TableSet[]): Result<Pick<DatabasePage, 'tables' | 'columns'>> {
  const tables = new Set<string>();
  const columns = new Set<string>();
  for (const set of sets) {
    const there = hasSet(rows, set, columns);
    if (!there.ok) return there;
    if (there.value) for (const table of Object.keys(set)) tables.add(table);
  }
  return ok({ tables, columns });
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
  const most = Math.min(asked.most ?? MAX_PAGE_ROWS, MAX_LIST_ROWS);
  // One row more than a page holds shows that the query has more.
  const given = rows(asked.sql, asked.params ?? [], most + 1, row => {
    bytes += rowBytes(row);
    more = page.length >= most || (page.length > 0 && bytes > MAX_BATCH_BYTES);
    if (!more) page.push(row);
    return !more;
  });
  return given.ok ? ok({ rows: page, more }) : given;
}

/**
 * One page of a database of another agent. `query` gets the tables and the optional columns that are there, and it gives
 * the query of the page, or undefined for a page with no rows. A set of which only a part is there, a view or a virtual
 * table in the place of a table, or a missing column that is not optional gives `BAD_INPUT`. Any other fault is one of
 * `openForeign`.
 */
export function readDatabasePage(
  path: string, sets: readonly TableSet[],
  query: (tables: ReadonlySet<string>, columns: ReadonlySet<string>) => PageQuery | undefined,
): Result<DatabasePage> {
  const opened = openForeign(path);
  if (!opened.ok) return opened;
  try {
    return opened.value.read<DatabasePage>(rows => {
      const shape = shapeOf(rows, sets);
      if (!shape.ok) return shape;
      const asked = query(shape.value.tables, shape.value.columns);
      if (asked === undefined) return ok({ ...shape.value, rows: [], more: false });
      const page = pageOf(rows, asked);
      return page.ok ? ok({ ...shape.value, ...page.value }) : page;
    });
  } finally {
    // The page is tested, and a close of a database that was only read changes no file.
    opened.value.close();
  }
}
