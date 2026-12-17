import { doctor, handlers, install, uninstall } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { Doctor, ForgetParticipant, HookHandler, Install, PurgeParticipant, Result, Uninstall } from '@internal/contract';
import {
  doctor as curationDoctor, forget, handlers as curationHandlers, install as curationInstall, loadCuration, purge,
  uninstall as curationUninstall,
} from '@internal/curation';

export interface Registration {
  readonly name: typeof NAMES.archiveDir | typeof NAMES.curationDir;
  readonly handlers: readonly HookHandler[];
  /** Loads what the synchronous steps below need. A command awaits it once, before it takes the install lock. */
  readonly load?: () => Promise<Result<void>>;
  readonly install: Install;
  readonly uninstall: Uninstall;
  readonly doctor: Doctor;
  readonly forget?: ForgetParticipant;
  readonly purge?: PurgeParticipant;
}

export const registry: readonly Registration[] = Object.freeze([
  { name: NAMES.archiveDir, handlers, install, uninstall, doctor },
  {
    name: NAMES.curationDir, handlers: curationHandlers, load: loadCuration, install: curationInstall,
    uninstall: curationUninstall, doctor: curationDoctor, forget, purge,
  },
]);
