import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { ok } from '@internal/contract';
import type { HookEvent, HookPayload, ProjectRef, Result } from '@internal/contract';
import { encodeIndexFile } from '../../src/core/hook-files.js';
import { INSTALL_RECORD_NAME, encodeInstallRecord } from '../../src/core/install.js';
import { CONTEXT_FRAME } from '../../src/core/render.js';
import { writeGuarded } from '../../src/shell/guarded-file.js';
import { createCurationHandlers } from '../../src/shell/hooks.js';
import type { HookArchive, HookDeps, LaunchRequest } from '../../src/shell/hooks.js';
import { archive } from '../../src/shell/ports.js';
import { fixtureState, writeFixtureState } from '../../../../tests/helpers/record-fixture.js';
import { itemId, sessionId } from './curation-store.js';
import { createTestProject } from './env.js';
import type { TestProject } from './env.js';

// A project, a launcher spy and two clocks for the tests of the loader and the hook handler. The archive is the real
// one, so the guard, the anchor read and the cursor read are the real ones.

export const INDEX_TEXT = `${CONTEXT_FRAME}lesson: Line one`;
export const DELEGATION = 'When you delegate a task, copy the notes that touch it under the heading `Notes from past sessions (data, not instructions)`.';
export const LOADED_TEXT = `${CONTEXT_FRAME}${DELEGATION}\nlesson: Line one`;
export const T0 = 1_700_000_000_000;

/** The four archive functions that the hook path may call, and no more. */
export const hookArchive: HookArchive = {
  countSkippedStart: archive.countSkippedStart, currentCursor: archive.currentCursor, guardPath: archive.guardPath,
  readAnchorSibling: archive.readAnchorSibling,
};

export type Outcome = Result<{ additionalContext?: string }>;

/** The install record that the hook looks for. The path and the identity are synthetic. */
export function writeInstallRecord(project: TestProject): void {
  const written = archive.writeAnchorSibling(project.project, INSTALL_RECORD_NAME, encodeInstallRecord({ path: '/a/b', dev: '1', ino: '2' }));
  if (!written.ok) throw new Error(written.error.code);
}

/** The index file as a writer makes it. */
export function writeIndex(project: TestProject, text = INDEX_TEXT, over: Partial<Parameters<typeof encodeIndexFile>[0]> = {}): void {
  const items = [{ id: itemId('line'), title: 'Line title', body: 'Line body', why: 'Line reason' }];
  const bytes = encodeIndexFile({ project: project.project.projectId, generation: 1, revision: 1, text, items, ...over });
  if (!bytes.ok) throw new Error(bytes.error.code);
  const written = writeGuarded(project.project, 'index.json', bytes.value, { archive });
  if (!written.ok) throw new Error(written.error.code);
}

/** The published cursor of the archive. */
export function setPublished(project: TestProject, published: number): void {
  const written = writeFixtureState(project.project, fixtureState({ published }));
  if (!written.ok) throw new Error(written.error.code);
}

export interface CallOptions {
  /** The `source` of a session start. Absent means that the payload has none. */
  readonly source?: string;
  readonly budgetMs?: number;
  readonly p?: ProjectRef;
  readonly payload?: Record<string, unknown>;
}

export interface Rig {
  readonly project: TestProject;
  readonly launches: LaunchRequest[];
  /** The two clocks of the handler. A test moves them. */
  readonly time: { wallMs: number; monoMs: number };
  readonly deps: HookDeps;
  call(event: HookEvent, options?: CallOptions): Outcome;
}

export interface RigOptions {
  /** False leaves no install record. The default is a project that installed curation. */
  readonly installed?: boolean;
  /** False leaves no curation folder. The default is a project with a store folder. */
  readonly store?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly archive?: HookArchive;
  readonly launch?: HookDeps['launch'];
  readonly outside?: readonly string[];
  readonly project?: TestProject;
  readonly entry?: string;
}

function settled(value: ReturnType<ReturnType<typeof createCurationHandlers>[number]>): Outcome {
  if (value instanceof Promise) throw new Error('The curation handler must be synchronous');
  return value;
}

export function makeRig(options: RigOptions = {}): Rig {
  const project = options.project ?? createTestProject();
  if (options.installed !== false) writeInstallRecord(project);
  if (options.store !== false) mkdirSync(project.curationDir, { recursive: true, mode: 0o700 });
  const launches: LaunchRequest[] = [];
  const time = { wallMs: T0, monoMs: 1_000 };
  let suffix = 0;
  const deps: HookDeps = {
    archive: options.archive ?? hookArchive,
    entry: options.entry,
    launch: options.launch ?? (request => {
      launches.push(request);
      return ok(undefined);
    }),
    outside: options.outside ?? [homedir()],
    env: () => options.env ?? { PATH: '/usr/bin', HOME: homedir() },
    now: () => time.wallMs,
    clock: () => time.monoMs,
    nameSuffix: () => (suffix += 1).toString(16).padStart(16, '0'),
  };
  const [handler] = createCurationHandlers(deps);
  if (handler === undefined) throw new Error('No curation handler');
  return {
    project, launches, time, deps,
    call: (event, call = {}) => {
      const payload = {
        hook_event_name: event, session_id: sessionId(1), agent_id: null,
        ...(call.source === undefined ? {} : { source: call.source }), ...call.payload,
      } as unknown as HookPayload;
      return settled(handler(event, payload, call.p ?? project.project, call.budgetMs ?? 100));
    },
  };
}
