import { err } from '@internal/contract';
import type { Doctor, HookHandler, Install, Uninstall } from '@internal/contract';

export const handlers: readonly HookHandler[] = Object.freeze([]);

// The CLI does not expose these actions until the lifecycle commands exist.
export const install: Install = () => err('INTERNAL');
export const uninstall: Uninstall = () => err('INTERNAL');
export const doctor: Doctor = () => err('INTERNAL');
