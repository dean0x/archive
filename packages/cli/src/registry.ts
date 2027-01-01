import { doctor, handlers, install, uninstall } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { Doctor, ForgetParticipant, HookHandler, PurgeParticipant, Result, Uninstall } from '@internal/contract';
import {
  checkUpgrade, createHandlers, doctor as curationDoctor, forget, install as curationInstall, loadCuration, purge,
  uninstall as curationUninstall,
} from '@dean0x/curation';

export interface Registration {
  readonly name: typeof NAMES.archiveDir | typeof NAMES.curationDir;
  readonly handlers: readonly HookHandler[];
  /** Loads what the synchronous steps below need. A command awaits it once, before it takes the install lock. */
  readonly load?: () => Promise<Result<void>>;
  readonly install: typeof curationInstall;
  readonly checkUpgrade?: typeof checkUpgrade;
  readonly uninstall: Uninstall;
  readonly doctor: Doctor;
  readonly forget?: ForgetParticipant;
  readonly purge?: PurgeParticipant;
}

export const registry: readonly Registration[] = Object.freeze([
  { name: NAMES.archiveDir, handlers, install, uninstall, doctor },
  {
    name: NAMES.curationDir, handlers: createHandlers({ entry: process.argv[1] }), load: loadCuration, install: curationInstall,
    uninstall: curationUninstall, checkUpgrade, doctor: curationDoctor, forget, purge,
  },
]);
