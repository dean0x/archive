import { isUtf8 } from 'node:buffer';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { MACHINE_FILE_MAX_BYTES, NAMES, err, ok, parseJson, parseMachineFile } from '@internal/contract';
import type { MachineFile, MachineProject, ProjectRef, Result } from '@internal/contract';
import { inspectPrivate, readPrivate, statPath } from '../fsx.js';
import type { PathStat } from '../fsx.js';

/**
 * The read of the machine file `<home>/.archive-machine/machine.json`, with the one form that the file can have. A
 * hook parent loads this module, so it takes no lock and writes nothing. `machine-file.ts` changes the file.
 */

export type MachineRead =
  | { readonly state: 'absent' | 'unsafe' }
  | { readonly state: 'valid'; readonly file: MachineFile };

export interface MachinePlace {
  readonly folder: string;
  readonly path: string;
}

/** A home that is a link is resolved first, because the lock of a change asks for a real folder. */
export function placeIn(home: string): Result<MachinePlace> {
  if (typeof home !== 'string' || !isAbsolute(home)) return err('BAD_INPUT');
  let real: string;
  try {
    real = realpathSync(home);
  } catch {
    return err('BAD_INPUT');
  }
  const stat = statPath(real);
  if (!stat.ok || !stat.value?.isDirectory() || real === dirname(real)) return err('BAD_INPUT');
  const folder = join(real, NAMES.machineDir);
  return ok({ folder, path: join(folder, NAMES.machineFile) });
}

const UNSAFE: Result<MachineRead> = ok(Object.freeze({ state: 'unsafe' }));
const ABSENT: Result<MachineRead> = ok(Object.freeze({ state: 'absent' }));

export function readAt({ folder, path }: MachinePlace, stat?: PathStat): Result<MachineRead> {
  for (const [target, kind] of [[folder, 'directory'], [path, 'file']] as const) {
    const found = inspectPrivate(target, kind, stat);
    if (!found.ok) return found.error.code === 'CONCURRENT_CHANGE' ? found : UNSAFE;
    if (found.value === undefined) return ABSENT;
  }
  const bytes = readPrivate(path, MACHINE_FILE_MAX_BYTES);
  if (!bytes.ok) {
    if (bytes.error.code === 'CONCURRENT_CHANGE') return bytes;
    return bytes.error.code === 'NOT_FOUND' ? ABSENT : UNSAFE;
  }
  if (!isUtf8(bytes.value)) return UNSAFE;
  const json = parseJson(bytes.value.toString('utf8'));
  const file = json.ok ? parseMachineFile(json.value) : json;
  return file.ok ? ok({ state: 'valid', file: file.value }) : UNSAFE;
}

export function readMachineFile(home: string = homedir(), stat?: PathStat): Result<MachineRead> {
  const place = placeIn(home);
  return place.ok ? readAt(place.value, stat) : place;
}

export const rowOf = (p: ProjectRef): MachineProject => ({ id: p.projectId, root: p.root, store: p.storeDir });

export const isRow = (a: MachineProject, b: MachineProject): boolean =>
  a.id === b.id && a.root === b.root && a.store === b.store;

/** Is this project on the list, with the same id, root and store? */
export function isListed(file: MachineFile, p: ProjectRef): boolean {
  const row = rowOf(p);
  return file.projects.some(listed => isRow(listed, row));
}
