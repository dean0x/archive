// The released packages of the npm registry, for the tests that share one store between an old and the new version.
// Only a run with `ARCHIVE_MIXED=1` installs one. `ARCHIVE_PROOF_DIR` keeps the installed packages between runs.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createScratch } from './agent-scratch.js';

export const MIXED = process.env.ARCHIVE_MIXED === '1';

/** The released versions of `@dean0x/archive` that share a store with this build. */
export const OLD_ARCHIVES = ['0.2.3', '0.2.5'] as const;
export type OldArchive = (typeof OLD_ARCHIVES)[number];
export const OLD_CURATION = '0.2.0';

// A curation package is a library with no program. This one calls it: `<library> worker` runs the note worker,
// `<library> notes` searches the notes for the word of the lesson of the tests, and `<library> <sub>` runs
// `curation <sub>` in the folder of the process.
const CURATION_PROGRAM = `import { pathToFileURL } from 'node:url';
const [library, verb] = process.argv.slice(2);
const curation = await import(pathToFileURL(library).href);
if (verb === 'worker') {
  await curation.runCurationWorker();
} else if (verb === 'notes') {
  const found = await curation.runNotesCommand(['lantern'], { cwd: process.cwd(), env: process.env });
  process.stdout.write((found.ok ? found.value : found.error) + '\\n');
  process.exitCode = found.ok ? 0 : 1;
} else {
  const result = await curation.runCurationCommand([verb], { cwd: process.cwd() });
  for (const line of result.stdout) process.stdout.write(line + '\\n');
  for (const line of result.stderr) process.stderr.write(line + '\\n');
  process.exitCode = result.exitCode;
}
`;

export interface Released {
  /** The `archive` program of each old version. */
  readonly bins: Readonly<Record<OldArchive, string>>;
  /** The arguments of Node that run the old curation package, before its subcommand or `worker`. */
  readonly curation: readonly string[];
  /** Kills each child that still runs. With no `ARCHIVE_PROOF_DIR`, it also removes the packages. */
  readonly close: () => void;
}

/** Install each released package at its exact version, with no install scripts and a scratch npm cache and HOME. */
export async function installReleased(): Promise<Released> {
  const scratch = createScratch('released');
  const archive = async (version: OldArchive): Promise<string> =>
    join(await scratch.install(`archive-${version}`, '@dean0x/archive', version), 'dist', 'bin.js');
  // One install at a time: they share the npm cache.
  const first = await archive('0.2.3');
  const second = await archive('0.2.5');
  const curation = await scratch.install(`curation-${OLD_CURATION}`, '@dean0x/curation', OLD_CURATION);
  const program = join(scratch.folder('programs'), 'curation.mjs');
  writeFileSync(program, CURATION_PROGRAM);
  return {
    bins: { '0.2.3': first, '0.2.5': second },
    curation: [program, join(curation, 'dist', 'index.js')],
    close: scratch.close,
  };
}
