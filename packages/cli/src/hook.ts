import { hasConsentMark, isManagedProject, logHookError, readConsent, resolveHookProject, writeConsentMark } from '@internal/archive';
import { ERROR_CODES, HOOK_EVENTS, NAMES, err, ok, parseHookPayload, parseJson } from '@internal/contract';
import type { ErrorCode, HookEvent, HookHandler, HookPayload, ProjectRef, Result } from '@internal/contract';
import { registry } from './registry.js';
import type { Registration } from './registry.js';

export const HANDLER_BUDGET_MS = 100;

interface HookDependencies {
  readonly consentPath?: string | undefined;
  readonly registry: readonly Pick<Registration, 'name' | 'handlers'>[];
  readonly resolveProject: (dir: string | undefined, payload?: HookPayload) => Result<ProjectRef>;
  readonly logError: (p: ProjectRef, entry: { code: ErrorCode; sessionId?: string }, name: Registration['name']) => unknown;
}

function isHookEvent(value: string | undefined): value is HookEvent {
  return HOOK_EVENTS.some(event => event === value);
}

function decode(input: Result<string>): Result<HookPayload> {
  if (!input.ok) return input;
  const json = parseJson(input.value);
  return json.ok ? parseHookPayload(json.value) : json;
}

async function runHandler(
  handler: HookHandler, event: HookEvent, payload: HookPayload, project: ProjectRef, readOnly: boolean,
): Promise<Result<{ additionalContext?: string }>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Result<{ additionalContext?: string }>>(resolve => {
    // Keep the event loop alive until the next handler can run, even for an idle promise.
    timer = setTimeout(() => resolve(err('INTERNAL')), HANDLER_BUDGET_MS);
  });
  try {
    const answer = readOnly
      ? handler(event, payload, project, HANDLER_BUDGET_MS, 'read-only')
      : handler(event, payload, project, HANDLER_BUDGET_MS);
    const result = await Promise.race([timeout, answer]);
    // Copy only known fields inside the handler boundary. A bad result cannot stop the next handler.
    if (!result.ok) {
      const code = result.error.code;
      return ERROR_CODES.includes(code) ? err(code) : err('INTERNAL');
    }
    const { additionalContext } = result.value;
    if (additionalContext === undefined) return ok({});
    return typeof additionalContext === 'string' ? ok({ additionalContext }) : err('INTERNAL');
  } catch {
    return err('INTERNAL');
  } finally {
    clearTimeout(timer);
  }
}

function report(deps: HookDependencies, project: ProjectRef, name: Registration['name'], code: ErrorCode, sessionId?: string): void {
  try {
    void deps.logError(project, sessionId === undefined ? { code } : { code, sessionId }, name);
  } catch {
    // A log failure cannot stop the other handlers.
  }
}

export async function dispatchHook(
  event: string | undefined, input: Result<string>, dir: string | undefined, deps: HookDependencies,
): Promise<string | undefined> {
  if (!isHookEvent(event)) return undefined;
  const payload = decode(input);
  const project = payload.ok ? deps.resolveProject(dir, payload.value) : deps.resolveProject(dir);
  if (!project.ok) return undefined;
  const consent = readConsent(project.value, deps.consentPath);
  if (consent?.id === null || (consent === undefined && isManagedProject(project.value))) return undefined;
  if (!payload.ok || payload.value.hook_event_name !== event) {
    report(deps, project.value, NAMES.archiveDir, payload.ok ? 'BAD_INPUT' : payload.error.code);
    return undefined;
  }

  const data = Object.freeze(payload.value);
  let readOnly = false;
  if (consent !== undefined) {
    const newSession = event === 'SessionStart' && (data.source === 'startup' || data.source === 'clear');
    if (newSession) {
      const written = writeConsentMark(project.value, data.session_id, consent.id);
      if (!written.ok) report(deps, project.value, NAMES.archiveDir, written.error.code, data.session_id);
      readOnly = !written.ok;
    } else {
      const marked = hasConsentMark(project.value, data.session_id, consent.id);
      if (!marked && event !== 'SessionStart') return undefined;
      readOnly = !marked;
    }
  }
  const context: string[] = [];
  for (const { name, handlers } of deps.registry) {
    for (const handler of handlers) {
      const result = await runHandler(handler, event, data, project.value, readOnly);
      if (!result.ok) report(deps, project.value, name, result.error.code, data.session_id);
      else if (result.value.additionalContext) context.push(result.value.additionalContext);
    }
  }
  if (context.length === 0) return undefined;
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context.join('\n') } })}\n`;
}

export function runHook(event: string | undefined, input: Result<string>): Promise<string | undefined> {
  const output = dispatchHook(event, input, process.env[NAMES.claudeProjectDirEnv], {
    registry, consentPath: process.env[NAMES.consentFileEnv],
    resolveProject: (dir, payload) => resolveHookProject(dir, payload, process.env[NAMES.claudeConfigDirEnv]),
    logError: logHookError,
  });
  const handlerCount = registry.reduce((sum, entry) => sum + entry.handlers.length, 0);
  // Allow one extra budget for logs and dispatch.
  const watchdog = setTimeout(() => process.exit(0), (handlerCount + 1) * HANDLER_BUDGET_MS).unref();
  return output.finally(() => clearTimeout(watchdog));
}
