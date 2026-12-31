import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import { openForeign } from '../sqlite.js';
import type { ForeignRows, SqlRow, SqlValue } from '../sqlite.js';
import type { FormFile } from './form.js';

/** A row and a value of a page, for a reader: only this module uses the wrapper. */
export type { SqlRow, SqlValue };

/**
 * The pages that a reader takes from the database of another agent. Each page opens the database, tests its shape, reads
 * and closes it again. Nothing stays open between two pages. Here are also the parts that each such reader needs: the
 * list of the sessions, and the rows of a session in groups.
 */

const MAX_PAGE_ROWS = 500;
/** The most rows of a page that asks for more than `MAX_PAGE_ROWS`, so the most rows of one session in one list. */
export const MAX_LIST_ROWS = 200_000;
/** A value above this size is never loaded. */
const MAX_VALUE_BYTES = 8 * 1024 * 1024;
/** The most rows of one query by key, and the most bytes of their content, except for the first one. */
const CHUNK_ROWS = 200;
const CHUNK_BYTES = MAX_BATCH_BYTES / 2;
/** The longest id of a session that a reader takes. */
export const MAX_ID_CHARS = 200;
const NO_HASH = '0'.repeat(64);
/** The most parents above a session that a list follows. */
const MAX_PARENTS = 8;
/** The longest folder that a list gives for a session. */
const MAX_FOLDER_CHARS = 4_096;
/** The files of a chunk of a database read, which keeps no place in a file. */
export const DATABASE_FILES: Readonly<Record<string, FormFile>> =
  Object.freeze({ main: { offset: 0, size: 0, mtime_ms: 0, head_fingerprint: NO_HASH, tail_fingerprint: NO_HASH } });

/** The order of two keys or times of rows: numbers by value, and texts as SQLite orders ASCII texts. */
export const compareKeys = <Key extends bigint | string>(a: Key, b: Key): number => (a < b ? -1 : Number(a > b));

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

/** The SQL of a JSON value that a reader can take, else null. `column` is a name in the code, never data. */
export const readableJson = (column: string): string =>
  `CASE WHEN typeof(${column}) = 'text' AND octet_length(${column}) <= ${MAX_VALUE_BYTES} AND json_valid(${column}) ` +
  `THEN ${column} END`;

/**
 * True in SQL for a session whose parent `start` is, or is below, a session for which `unlisted` is true of its row `a`,
 * and for one whose parents do not end within the limit, as in a circle. A parent with no row changes nothing. The
 * names and the conditions are code, never data.
 */
export const belowUnlistedSql = (table: string, parent: string, start: string, unlisted: string): string =>
  `EXISTS (WITH RECURSIVE up(id, level) AS (SELECT ${start}, 1 UNION ALL SELECT p.${parent}, up.level + 1 ` +
  `FROM up JOIN ${table} p ON p.id = up.id WHERE up.level <= ${MAX_PARENTS}) ` +
  `SELECT 1 FROM up JOIN ${table} a ON a.id = up.id WHERE up.level > ${MAX_PARENTS} OR ${unlisted})`;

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

/** The field of a list entry for the folder of its session now. A value that can not be a folder gives none. */
export const listedFolder = (value: SqlValue | undefined): { readonly folder?: string } =>
  (typeof value === 'string' && value !== '' && value.length <= MAX_FOLDER_CHARS ? { folder: value } : {});

export interface SessionList<Entry> {
  readonly sessions: readonly Entry[];
  /** True if a session was not listed: the limit was reached, or its row can not be read. */
  readonly limited: boolean;
}

export interface SessionPages<Entry> {
  /** The cursor of the first page. */
  readonly first: SqlValue;
  /** One page of the rows after the cursor. */
  readonly page: (cursor: SqlValue) => Result<DatabasePage>;
  /** The cursor after this row, or undefined for a row that gives none. */
  readonly after: (row: SqlRow) => SqlValue | undefined;
  /** The entry of one row, null for a row that is not listed, or undefined for one that can not be read. */
  readonly entryOf: (row: SqlRow) => Entry | null | undefined;
}

/** The sessions of a database, at most `most`, in the order of the pages. A database that is not there holds none. */
export function listSessions<Entry>(most: number, pages: SessionPages<Entry>): Result<SessionList<Entry>> {
  const sessions: Entry[] = [];
  let cursor = pages.first;
  let limited = false;
  // Each page that has more gives at least one row.
  for (let count = 0; count <= most; count += 1) {
    const given = pages.page(cursor);
    if (!given.ok) return given.error.code === 'NOT_FOUND' && count === 0 ? ok({ sessions, limited }) : given;
    for (const row of given.value.rows) {
      const entry = pages.entryOf(row);
      if (entry === null) continue;
      if (sessions.length >= most) return ok({ sessions, limited: true });
      if (entry === undefined) limited = true;
      else sessions.push(entry);
    }
    const last = given.value.rows.at(-1);
    const next = last === undefined ? undefined : pages.after(last);
    if (!given.value.more || next === undefined) break;
    cursor = next;
  }
  return ok({ sessions, limited });
}

/** The items of each query, in order. `bytes` is the size of the content of an item. */
export function groupsOf<Item extends { readonly bytes: number }>(items: readonly Item[]): readonly (readonly Item[])[] {
  const groups: Item[][] = [];
  let bytes = 0;
  for (const one of items) {
    const group = groups.at(-1);
    if (group === undefined || group.length >= CHUNK_ROWS || bytes + one.bytes > CHUNK_BYTES) {
      groups.push([one]);
      bytes = one.bytes;
    } else {
      group.push(one);
      bytes += one.bytes;
    }
  }
  return groups;
}

/** The rows of these keys that are still there, by their column `id`. `page` reads the rows of the keys that it gets. */
export function fetchByKey(
  keys: readonly SqlValue[], page: (wanted: readonly SqlValue[]) => Result<DatabasePage>,
): Result<ReadonlyMap<SqlValue, SqlRow>> {
  const found = new Map<SqlValue, SqlRow>();
  for (let start = 0; start < keys.length; start += CHUNK_ROWS) {
    let wanted = keys.slice(start, start + CHUNK_ROWS);
    const most = wanted.length;
    // Each page that has more gives at least one row.
    for (let pages = 0; pages < most && wanted.length > 0; pages += 1) {
      const given = page(wanted);
      if (!given.ok) return given;
      for (const row of given.value.rows) found.set(row['id'] ?? null, row);
      if (!given.value.more) break;
      wanted = wanted.filter(one => !found.has(one));
    }
  }
  return ok(found);
}
