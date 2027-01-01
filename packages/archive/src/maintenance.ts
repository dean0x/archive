import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { addSession as send, letInSession as letIn } from './agents/add.js';
import type { AddOptions, AddReport, LetInOptions, LetInReport } from './agents/add.js';
import { formSourceLocator } from './agents/scan.js';
import { activeVariables } from './agents/table.js';
import { readConsent } from './capture/consent.js';
import { forgetSessions } from './forget.js';
import type { ForgetPlanned, ForgetReport } from './forget.js';
import type { ForgetSelection } from './agents/copies.js';
import { replaceIndex } from './index/generation.js';
import { recheckProject, standaloneWorkerProject } from './project.js';
import { rerunRedaction as rerun, sourceLocator } from './redact/rerun.js';
import type { RerunOptions, RerunReport } from './redact/rerun.js';

export { planForget } from './forget.js';
export type { ForgetPlanned, ForgetReport, ForgetSelection, RerunReport };

export interface ReindexReport {
  /** The index generation that the rebuild published. */
  readonly generation: number;
}

/** The variables for source lookup and consent, with the ones that move the sessions of another agent. */
const ENV_KEYS: readonly string[] = [NAMES.claudeConfigDirEnv, 'HOME', NAMES.consentFileEnv, ...activeVariables()];

/** Take only the values that the rerun reads. */
function parseEnv(input: unknown): Result<NodeJS.ProcessEnv> {
  try {
    if (typeof input !== 'object' || input === null) return err('BAD_INPUT');
    const env: NodeJS.ProcessEnv = {};
    for (const key of ENV_KEYS) {
      const value: unknown = Reflect.get(input, key);
      if (value === undefined) continue;
      if (key === NAMES.consentFileEnv) {
        env[key] = typeof value === 'string' && !value.includes('\0') ? value : '';
      } else {
        if (typeof value !== 'string') return err('BAD_INPUT');
        env[key] = value;
      }
    }
    return ok(env);
  } catch {
    return err('BAD_INPUT');
  }
}

/** `forget` of a list of sessions (contract 7.5). With `planned`, the store must still give that plan. */
export function forget(p: ProjectRef, sessionIds: unknown, planned?: ForgetPlanned): Result<ForgetReport> {
  return forgetSessions(p, sessionIds, planned === undefined ? {} : { planned });
}

/** `reindex` (contract 5.4): a new index generation from the record. The cursor and every record stay. */
export function reindex(p: ProjectRef): Result<ReindexReport> {
  return replaceIndex(p);
}

/**
 * `redact --rerun` (contract 7.3). The sources are the Claude Code folder that `env` names and, in a stand-alone
 * project, the sessions of other agents that a scan would read. A managed project gets no source of another agent.
 */
export async function rerunRedaction(
  p: ProjectRef, env: unknown, options: Pick<RerunOptions, 'makeRunner'> = {},
): Promise<Result<RerunReport>> {
  const parsed = parseEnv(env);
  if (!parsed.ok) return parsed;
  const consent = readConsent(p, parsed.value[NAMES.consentFileEnv]);
  if (consent?.id === null) return rerun(p, options);
  if (consent === undefined) {
    const standalone = standaloneWorkerProject(p);
    if (!standalone.ok) return rerun(p, options);
    return rerun(p, {
      ...options, sources: sourceLocator(p, parsed.value), formSources: formSourceLocator(p, { env: parsed.value }),
      sourceGuard: { managed: false, current: () => recheckProject(standalone.value).ok },
    });
  }
  return rerun(p, {
    ...options, sources: sourceLocator(p, parsed.value), sourceGuard: { managed: true, current: consent.isCurrent },
  });
}

/** `archive add`. The arguments come from the caller of the package, so their shape is checked first. */
export async function addSession(p: ProjectRef, bytes: unknown, options: unknown): Promise<Result<AddReport>> {
  try {
    if (!(bytes instanceof Uint8Array) || typeof options !== 'object' || options === null) return err('BAD_INPUT');
    if (typeof Reflect.get(options, 'env') !== 'object') return err('BAD_INPUT');
  } catch {
    return err('BAD_INPUT');
  }
  return ok(await send(p, bytes, options as AddOptions));
}

/** `archive add --held`. */
export function letInSession(p: ProjectRef, sessionId: unknown, options: unknown): Result<LetInReport> {
  try {
    if (typeof sessionId !== 'string' || typeof options !== 'object' || options === null) return err('BAD_INPUT');
    if (typeof Reflect.get(options, 'env') !== 'object' || typeof Reflect.get(options, 'entry') !== 'string') {
      return err('BAD_INPUT');
    }
  } catch {
    return err('BAD_INPUT');
  }
  return ok(letIn(p, sessionId, options as LetInOptions));
}

export type { AddOptions, AddReport, LetInOptions, LetInReport };
export { matchSessions } from './match.js';
export type { MatchReport } from './match.js';
