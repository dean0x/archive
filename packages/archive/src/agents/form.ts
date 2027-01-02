import type {
  AddedAgent, AgentKey, AgentWay, ErrorCode, ProjectRef, PromptMark, Result, SourceFileOffset, SourceOffsets,
} from '@internal/contract';
import type { RootCache, SessionFolderOwner } from '../capture/source-root.js';
import type { SharedDatabase } from './cache-read.js';
import type { ToolUse } from './tools.js';

/**
 * The internal form of a session of another agent. A reader, or `archive add`, gives its rows in this form, and
 * `ingest.ts` writes them. No file holds the form, so it is free to change.
 */

export interface FormTime {
  /** A UTC time, or a time with its offset. */
  readonly at: string;
  /** False for a time that the reader estimated. */
  readonly exact: boolean;
}

/** The owner of a folder for the project that reads, for a session that ran in more than one folder. */
export type FolderOwner = (folder: string) => Result<SessionFolderOwner>;

/** The project for which a reader of the files or databases of each project takes its places. */
export interface ProjectScope {
  readonly p: ProjectRef;
  /** The work folders of the project that are known, also ones that are gone. */
  readonly folders: readonly string[];
  readonly roots?: RootCache;
  /** The wall clock, in milliseconds since the epoch. */
  readonly now?: () => number;
}

/** Why a reader does not take a database or file of a project. */
export type Refusal =
  'outside' | 'shared' | 'shared-before' | 'linked' | 'tracked' | 'no-answer' | 'unlisted' | 'no-list' | 'no-marks';

export interface ProjectPlaces {
  /** The files of this project that the reader takes, each real file one time. */
  readonly places: readonly string[];
  /** The folders of the ones that it does not take. A path is for a report to the person, never for a log. */
  readonly refused: readonly { readonly folder: string; readonly reason: Refusal }[];
  /** Set if a file of this project can be missing from `places`, with the code of why. */
  readonly unread?: ErrorCode;
  /** Of these places, only the sessions that start after this second since 1970 are read. */
  readonly since?: ReadonlyMap<string, number>;
  /** The databases that another project used, as the cache does not hold them yet. A scan keeps them there. */
  readonly shared?: readonly SharedDatabase[];
}

export interface FormSession {
  readonly agent: AgentKey | AddedAgent;
  readonly way: AgentWay;
  readonly nativeId: string;
  /** For the project check of the caller and for the rule for secret files. It is never stored. */
  readonly folder: string;
  readonly startedAt: FormTime;
  readonly productVersion: string | null;
  readonly gitBranch: string | null;
  readonly copyOf: { readonly agent: AgentKey; readonly nativeId: string } | null;
  /** The native id of the session of the same agent that started this one as a subagent. */
  readonly parent: string | null;
}

/** A row that another row names: by its native id, or by its position in the read, from 0. */
export type FormPlace = { readonly nativeId: string } | { readonly row: number };

export type FormRow = {
  readonly nativeId: string | null;
  /** The index of the text in its source row, from 0. */
  readonly part: number;
  /** Null for a row with no time. */
  readonly time: FormTime | null;
  /** The id of a subagent. */
  readonly sub: string | null;
  /** The native id of an older row that this row replaces. It asks for a read from the start. */
  readonly replaces: string | null;
  /** Set on a row of a copy whose source does not hold it now. It is never stored. */
  readonly onlyHere?: true;
  /** Set on a row that ran in another project. It is not stored, and the rule for secret files still sees it. */
  readonly away?: true;
} & (
  | { readonly type: 'prompt'; readonly text: string; readonly mark: PromptMark; readonly imported: boolean }
  | { readonly type: 'answer' | 'summary' | 'note'; readonly text: string; readonly imported: boolean }
  | {
    readonly type: 'tool_call'; readonly callId: string; readonly tool: string; readonly use: ToolUse; readonly input: unknown;
    readonly imported: boolean;
    /** The current folder of the call for the rule for secret files, else the folder of the session. It is never stored. */
    readonly folder?: string;
    /** True if `tool` is a title, which can name a file. The rules then judge it with the input. It is never stored. */
    readonly titled?: true;
    /** True if the call can not be judged, so its result is dropped. The call stays. It is never stored. */
    readonly withheld?: true;
  }
  | { readonly type: 'tool_result'; readonly callId: string; readonly text: string; readonly imported: boolean }
  | { readonly type: 'dropped'; readonly what: 'picture' | 'encoded' | 'reasoning'; readonly imported: boolean }
  /** The rows from `from` up to this row are not on the present branch. */
  | { readonly type: 'undone'; readonly from: FormPlace }
  | { readonly type: 'unknown'; readonly name: string; readonly position: number; readonly bytes: number }
);

export const asOnlyHere = (row: FormRow): FormRow => ({ ...row, onlyHere: true });

/** Where one file of a session stands after the rows that were given. A reader of a shared file gives offset and size 0. */
export type FormFile = Pick<SourceFileOffset, 'offset' | 'size' | 'mtime_ms' | 'head_fingerprint' | 'tail_fingerprint'>;

/**
 * The next rows of a read, at most `MAX_BATCH_BYTES` of source. A file name is `main` or `agent-<id>.jsonl`. `files`
 * holds each file that these rows come from, and the first chunk of a read has at least one file.
 */
export interface FormChunk {
  readonly rows: readonly FormRow[];
  readonly files: Readonly<Record<string, FormFile>>;
  /** The rows of the source that were too large to read. */
  readonly oversize: number;
  readonly done: boolean;
  /**
   * True if these rows are a first part of a batch of the source, and the next chunk goes on in it. A source gives such
   * chunks only in a read from the start.
   */
  readonly batchGoesOn?: boolean;
  /**
   * Set on the last chunk of a read from the start that gave every row that the source holds now. A stored event that
   * no row of such a read gave is then marked `undone`. Its text stays. A source that can not say this leaves it out.
   */
  readonly whole?: boolean;
}

export interface FormRead {
  /** True for a read from the start of each file: the reader decided it, or no offsets were given. */
  readonly fromStart: boolean;
  next(): Result<FormChunk>;
}

export interface FormSource {
  readonly session: FormSession;
  /** The version of the reader, or null for `archive add`. A change of it gives a read from the start. */
  readonly reader: string | null;
  /**
   * For `archive add`: the call ids of the tool calls of this source. It can hold only the new lines of a session, so a
   * result of another call id can have its call in an earlier send.
   */
  readonly calls?: ReadonlySet<string>;
  /**
   * `offsets` are the stored ones for a normal read, or undefined for a read from the start. A read from the start
   * gives all files of the session, in the order of their start time.
   */
  open(offsets: SourceOffsets | undefined): Result<FormRead>;
}
