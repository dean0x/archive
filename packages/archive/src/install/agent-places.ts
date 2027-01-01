import { dirname, relative } from 'node:path';
import type { ProjectRef } from '@internal/contract';
import { readCache } from '../agents/cache-read.js';
import type { ProjectPlaces, ProjectScope, Refusal } from '../agents/form.js';
import { realFolders } from '../agents/project-git.js';
import { NOT_PRINTABLE } from '../agents/public-form.js';
import { AGENT_READERS } from '../agents/readers.js';
import type { AgentReader } from '../agents/readers.js';
import { sessionPlaces } from '../agents/table.js';
import type { AgentRow } from '../agents/table.js';
import { isWithin } from '../capture/source-root.js';
import type { RootCache } from '../capture/source-root.js';
import { statPath } from '../fsx.js';
import { workFoldersOf } from '../git.js';
import { recheckProject } from '../project.js';
import { agentHere } from './join-agents.js';

/**
 * The lines of `doctor` about the files that an agent keeps in each project: each one that is not read, and why. They
 * ask Git as the scan does, and open no history file and no database. A line names a folder only as a path below the
 * project folder or one of its work folders.
 */

const MAX_PLACE_LINES = 10;

const WHY: Readonly<Record<Refusal, string>> = Object.freeze({
  outside: 'it is not in this project',
  tracked: 'Git tracks it',
  shared: 'more than one project uses it',
  'shared-before':
    'another project used this database before. After its next scan, the archive reads sessions that start later',
  linked: 'it is a link',
  'no-answer': 'Git or the disk gave no answer about it',
  unlisted: 'the project list of Crush does not name it for this project. Start Crush one time in the project',
  'no-list': 'the archive can not use the project list of Crush (projects.json)',
  'no-marks': 'the archive can not read its marks (agents-marks.json)',
});

export interface PlaceLines {
  /** The places that are not read, or `undefined` if none was judged. */
  readonly refused?: number;
  readonly notes: readonly string[];
}

const NONE: PlaceLines = Object.freeze({ notes: Object.freeze([]) });

/** `bases` are the project folder, which is the first one, and the work folders, as real paths. */
function where(folder: string, bases: readonly string[]): string {
  // The deepest one, as a work folder can be inside the project folder.
  const base = bases.filter(one => isWithin(folder, one)).toSorted((a, b) => b.length - a.length)[0];
  if (base === undefined) return 'in a folder outside the project';
  const of = base === bases[0] ? 'the project folder' : 'a work folder';
  const below = relative(base, folder);
  if (below === '') return `in ${of}`;
  return NOT_PRINTABLE.test(below) ? `in a folder below ${of}` : `in ${below} of ${of}`;
}

function linesOf(product: string, scope: ProjectScope, { refused, since = new Map() }: ProjectPlaces): PlaceLines {
  const bases = realFolders(scope);
  const lines = [
    ...refused.map(one =>
      `The archive does not read the ${product} sessions ${where(one.folder, bases)}: ${WHY[one.reason]}.`),
    ...[...since].map(([path, second]) =>
      `The archive reads only the ${product} sessions ${where(dirname(path), bases)} that started after ` +
      `${new Date(second * 1000).toISOString()}: another project used this database before.`),
  ];
  const more = lines.length - MAX_PLACE_LINES;
  return { refused: refused.length, notes: more > 0 ? [...lines.slice(0, MAX_PLACE_LINES), `and ${more} more`] : lines };
}

/** The work folders of the project: the ones that a scan kept and the ones that Git names. */
function workFolderList(p: ProjectRef): readonly string[] {
  const cache = readCache(p);
  const listed = workFoldersOf(p.root);
  return [...new Set([...(cache.ok ? cache.value.folders : []), ...(listed.ok ? listed.value : [p.root])])];
}

/** True if one of these folders has a file of the reader, also one that can not be checked. */
const hasFile = (reader: AgentReader, folders: readonly string[]): boolean =>
  (reader.watched?.([], folders) ?? []).some((path) => {
    const found = statPath(path);
    return !found.ok || found.value !== undefined;
  });

/** With no place in the table, only a file in the project folder shows that the agent is used. */
function isUsed(row: AgentRow, reader: AgentReader, p: ProjectRef, env: NodeJS.ProcessEnv, home: string): boolean {
  return row.place === null ? hasFile(reader, [p.root]) : agentHere(row, env, home);
}

/** True for an agent with no place in the table that has its file in a work folder of the project. */
export function usedInProject(row: AgentRow, p: ProjectRef): boolean {
  const reader = row.place === null ? AGENT_READERS.find(one => one.agent === row.key) : undefined;
  return reader !== undefined && hasFile(reader, workFolderList(p));
}

/** For the active agents of one report. Git is asked for the work folders only when an agent needs them. */
export function placeLines(p: ProjectRef, env: NodeJS.ProcessEnv, home: string): (row: AgentRow) => PlaceLines {
  const location = recheckProject(p);
  // One answer of Git about a folder serves each agent.
  const roots: RootCache = new Map();
  let scope: ProjectScope | undefined;
  const scopeOf = (): ProjectScope => {
    if (scope !== undefined) return scope;
    scope = { p, folders: workFolderList(p), roots };
    return scope;
  };
  return (row) => {
    const reader = AGENT_READERS.find(one => one.agent === row.key);
    if (reader?.projectPlaces === undefined || !location.ok) return NONE;
    if (location.value.commonDir === null) {
      return isUsed(row, reader, p, env, home) ? { notes: [
        `The archive reads no ${row.product} sessions here, because it can not ask Git if their file belongs to this project.`,
      ] } : NONE;
    }
    const places = sessionPlaces(row, env);
    if (!places.ok) return NONE;
    const given = reader.projectPlaces(places.value ?? [], scopeOf());
    return given.ok ? linesOf(row.product, scopeOf(), given.value) : NONE;
  };
}
