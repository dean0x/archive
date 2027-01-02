import { ok, parseJson } from '@internal/contract';
import type { Result } from '@internal/contract';
import type { SessionFolderOwner } from '../capture/source-root.js';
import { DATABASE_FILES, guardedSql } from './database.js';
import type { DatabasePage, PageQuery, SqlValue } from './database.js';
import type { FormChunk, FormRead, FormRow } from './form.js';
import { undoneRow, unknownRow, withoutListedFiles } from './rows.js';
import type { RowLine } from './rows.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';

/**
 * What the reads of the two lines of OpenCode share. A session that began in 1.x and goes on in 2.x has rows of both, so
 * one read takes the rows of one line after those of the other.
 */

/**
 * A line `[<path>]`, also with the line numbers of a selection after the path. An editor puts a file that it embeds in a
 * prompt after such a line. Only a line with a separator between the brackets counts, so that the sections of a settings
 * file stay.
 */
const EMBEDDED_FILE = /^\[(?=.*[/\\])(.+?)(?::\d+(?:[-:]\d+)?)?\]$/gmu;

/** A prompt, cut from the header of a listed file that an editor embedded in it. `folder` is that of the prompt. */
export const withoutEmbeddedFiles = (said: string, folder: string): string =>
  withoutListedFiles(said, folder, EMBEDDED_FILE);

/** One page of the database of the session. */
export type Query = (query: PageQuery) => Result<DatabasePage>;

export const text = (column: string, as: string): string => guardedSql(column, as, 'text');
export const marksOf = (count: number): string => Array<string>(count).fill('?').join(', ');

/** A time in milliseconds that is a date, else undefined. */
export function millisOf(value: unknown): number | undefined {
  const millis = typeof value === 'bigint' ? Number(value) : value;
  return typeof millis === 'number' && millis >= 0 && !Number.isNaN(new Date(millis).getTime()) ? millis : undefined;
}

/** The fields of a stored JSON value, or undefined for a value that is no JSON object. */
export function jsonFields(value: SqlValue | undefined): Fields | undefined {
  const parsed = typeof value === 'string' ? parseJson(value) : undefined;
  return parsed?.ok === true ? fieldsOf(parsed.value) : undefined;
}

/** The rows of one part or message. `partial` is true if something of it is not in them. */
export interface Taken {
  readonly rows: readonly FormRow[];
  readonly oversize: number;
  readonly partial: boolean;
}

export const taken = (rows: readonly FormRow[], partial = false, oversize = 0): Taken => ({ rows, partial, oversize });
export const NOTHING = taken([]);
export const damaged = (line: RowLine): Taken => taken(unknownRow(line, 'opencode.damaged'), true);

/** What a read does with the rows of one message, by the folder in which they ran. */
export type Place = (made: Taken, folder: string | undefined) => Taken;

/**
 * The place of the rows of a session that ran in more than one folder: those of another project are marked as away,
 * and also each later summary, because it tells of that project. With a folder that is gone or not known, the read is
 * not whole, so that no stored event is marked as undone.
 */
export function projectPlace(owners: ReadonlyMap<string | undefined, SessionFolderOwner>): Place {
  let left = false;
  return (made, folder) => {
    const owner = owners.get(folder) ?? 'gone';
    const here = owner === 'this-project';
    left ||= !here && made.rows.length > 0;
    return {
      rows: made.rows.map(row => (here && !(left && row.type === 'summary') ? row : { ...row, away: true })),
      oversize: here ? made.oversize : 0,
      partial: made.partial || owner === 'gone',
    };
  };
}

/** What one read keeps for the marks of the prompts, over both lines. */
export interface Said {
  said: boolean;
}

/** Where a line puts the rows of a chunk. */
export interface Tally {
  take(made: Taken): void;
  /** The rows from the next one on are undone. Only the first call counts. */
  undone(): void;
}

/** The rows of one line of a session, in groups of messages. */
export interface Line {
  /** True if the list of the line holds a row that is in no group. */
  readonly partial: boolean;
  readonly groups: number;
  /** Read the groups in their order, each one time. */
  read(group: number, into: Tally): Result<void>;
}

/** One read from the start over the lines in their order: a chunk for each group. */
export function joinedRead(lines: readonly Line[]): FormRead {
  const steps = lines.flatMap(line => Array.from({ length: line.groups }, (_, group) => ({ line, group })));
  let step = 0;
  let given = 0;
  let undoneFrom: number | undefined;
  let partial = lines.some(line => line.partial);
  const next = (): Result<FormChunk> => {
    const rows: FormRow[] = [];
    let oversize = 0;
    const tally: Tally = {
      take(made) {
        rows.push(...made.rows);
        given += made.rows.length;
        oversize += made.oversize;
        partial ||= made.partial;
      },
      undone() {
        undoneFrom ??= given;
      },
    };
    const wanted = steps[step];
    step += 1;
    const read = wanted === undefined ? ok(undefined) : wanted.line.read(wanted.group, tally);
    if (!read.ok) return read;
    const done = step >= steps.length;
    if (done && undoneFrom !== undefined) rows.push(undoneRow(undoneFrom));
    return ok({ rows, files: DATABASE_FILES, oversize, done, ...(done && !partial ? { whole: true } : {}) });
  };
  return { fromStart: true, next };
}
