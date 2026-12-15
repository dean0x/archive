import { doctor, handlers, install, uninstall } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { Doctor, ForgetParticipant, HookHandler, Install, PurgeParticipant, Uninstall } from '@internal/contract';

export interface Registration {
  readonly name: typeof NAMES.archiveDir | typeof NAMES.curationDir;
  readonly handlers: readonly HookHandler[];
  readonly install: Install;
  readonly uninstall: Uninstall;
  readonly doctor: Doctor;
  readonly forget?: ForgetParticipant;
  readonly purge?: PurgeParticipant;
}

export const registry: readonly Registration[] = Object.freeze([
  { name: NAMES.archiveDir, handlers, install, uninstall, doctor },
]);
