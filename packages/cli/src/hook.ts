import { logHookError, resolveHookProject } from '@internal/archive';
import { HOOK_EVENTS, NAMES, err, parseHookPayload, parseJson } from '@internal/contract';
import type { ErrorCode, HookEvent, HookHandler, HookPayload, ProjectRef, Result } from '@internal/contract';
import { registry } from './registry.js';
import type { Registration } from './registry.js';

export const HANDLER_BUDGET_MS = 100;

interface HookDependencies {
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

async function runHandler(handler: HookHandler, event: HookEvent, payload: HookPayload, project: ProjectRef) {
  const deadline = performance.now() + HANDLER_BUDGET_MS;
  let watchdog: NodeJS.Timeout | undefined;
  const timeout = new Promise<ReturnType<HookHandler>>(resolve => {
    watchdog = setTimeout(() => resolve(err('INTERNAL')), HANDLER_BUDGET_MS).unref();
  });
  try {
    const result = await Promise.race([timeout, handler(event, payload, project, HANDLER_BUDGET_MS)]);
    return performance.now() >= deadline ? err('INTERNAL') : result;
  } catch {
    return err('INTERNAL');
  } finally {
    clearTimeout(watchdog);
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
  if (!payload.ok || payload.value.hook_event_name !== event) {
    report(deps, project.value, NAMES.archiveDir, payload.ok ? 'BAD_INPUT' : payload.error.code);
    return undefined;
  }

  const context: string[] = [];
  for (const { name, handlers } of deps.registry) {
    for (const handler of handlers) {
      const result = await runHandler(handler, event, payload.value, project.value);
      if (!result.ok) report(deps, project.value, name, result.error.code, payload.value.session_id);
      else if (result.value.additionalContext) context.push(result.value.additionalContext);
    }
  }
  if (context.length === 0) return undefined;
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context.join('\n') } })}\n`;
}

export function runHook(event: string | undefined, input: Result<string>): Promise<string | undefined> {
  return dispatchHook(event, input, process.env[NAMES.claudeProjectDirEnv], {
    registry,
    resolveProject: (dir, payload) => resolveHookProject(dir, payload, process.env[NAMES.claudeConfigDirEnv]),
    logError: logHookError,
  });
}
