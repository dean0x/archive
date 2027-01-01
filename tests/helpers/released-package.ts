// The released packages of the npm registry, for the tests that share one store between an old and the new version.
// `ARCHIVE_PROOF_DIR` keeps the installed packages between runs.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createScratch } from './agent-scratch.js';

/** The released versions of `@dean0x/archive` that share a store with this build. */
export const OLD_ARCHIVES = ['0.2.5', '0.3.0', '0.4.0'] as const;
export type OldArchive = (typeof OLD_ARCHIVES)[number];
/** The released versions of the curation library. */
export const OLD_CURATIONS = ['0.2.0', '0.3.0', '0.4.0'] as const;
export type OldCuration = (typeof OLD_CURATIONS)[number];

// A curation package is a library with no program. This one calls it: `<library> worker` runs the note worker,
// `<library> notes` searches the notes for the word of the lesson of the tests, and `<library> <sub>` runs
// `curation <sub>` with the further arguments in the folder of the process.
const CURATION_PROGRAM = `import { pathToFileURL } from 'node:url';
const [library, verb, ...rest] = process.argv.slice(2);
const curation = await import(pathToFileURL(library).href);
if (verb === 'worker') {
  await curation.runCurationWorker();
} else if (verb === 'notes') {
  const found = await curation.runNotesCommand(['lantern'], { cwd: process.cwd(), env: process.env });
  process.stdout.write((found.ok ? found.value : found.error) + '\\n');
  process.exitCode = found.ok ? 0 : 1;
} else {
  const result = await curation.runCurationCommand([verb, ...rest], { cwd: process.cwd() });
  for (const line of result.stdout) process.stdout.write(line + '\\n');
  for (const line of result.stderr) process.stderr.write(line + '\\n');
  process.exitCode = result.exitCode;
}
`;

export interface Released {
  /** The `archive` program of each old version. */
  readonly bins: Readonly<Record<OldArchive, string>>;
  /** The program that calls a curation library: the library comes after it, then its subcommand or `worker`. */
  readonly program: string;
  /** The arguments of Node that run each old curation package, before its subcommand or `worker`. */
  readonly curation: Readonly<Record<OldCuration, readonly string[]>>;
  /** Kills each child that still runs. With no `ARCHIVE_PROOF_DIR`, it also removes the packages. */
  readonly close: () => void;
}

/** Install each released package at its exact version, with no install scripts and a scratch npm cache and HOME. */
export async function installReleased(): Promise<Released> {
  const scratch = createScratch('released');
  const archive = async (version: OldArchive): Promise<string> =>
    join(await scratch.install(`archive-${version}`, '@dean0x/archive', version), 'dist', 'bin.js');
  const program = join(scratch.folder('programs'), 'curation.mjs');
  const curation = async (version: OldCuration): Promise<readonly string[]> =>
    [program, join(await scratch.install(`curation-${version}`, '@dean0x/curation', version), 'dist', 'index.js')];
  // One install at a time: they share the npm cache.
  const bins = { '0.2.5': await archive('0.2.5'), '0.3.0': await archive('0.3.0'), '0.4.0': await archive('0.4.0') };
  const libraries = {
    '0.2.0': await curation('0.2.0'), '0.3.0': await curation('0.3.0'), '0.4.0': await curation('0.4.0'),
  };
  writeFileSync(program, CURATION_PROGRAM);
  return { bins, program, curation: libraries, close: scratch.close };
}
