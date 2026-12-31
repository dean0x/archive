import {
  checkSessionPath, countHookMiss, hasConsentMark, isManagedProject, logHookError, openAgentStart, readConsent,
  resolveHookProject, writeConsentMark,
} from '@internal/archive';
import type { AgentStart, AgentStartOptions } from '@internal/archive';
import { ERROR_CODES, HOOK_EVENTS, NAMES, err, ok, parseHookPayload, parseJson } from '@internal/contract';
import type { ErrorCode, HookEvent, HookHandler, HookPayload, ProjectRef, Result } from '@internal/contract';
import { registry } from './registry.js';
import type { Registration } from './registry.js';

export const HANDLER_BUDGET_MS = 100;

interface HookDependencies {
  readonly consentPath?: string | undefined;
  /** The value of CLAUDE_CONFIG_DIR. */
  readonly configDir?: string | undefined;
  readonly registry: readonly Pick<Registration, 'name' | 'handlers'>[];
  readonly resolveProject: (dir: string | undefined, payload?: HookPayload) => Result<ProjectRef>;
  readonly logError: (p: ProjectRef, entry: { code: ErrorCode; sessionId?: string }, name: Registration['name']) => unknown;
  /** Count an event that had no session path. It gives a Result and does not throw. */
  readonly countMiss: (p: ProjectRef) => unknown;
}

function isHookEvent(value: string | undefined): value is HookEvent {
  return HOOK_EVENTS.some(event => event === value);
}

interface Decoded {
  readonly payload: Result<HookPayload>;
  /** A valid payload of this event with no session path. It is only counted. */
  readonly missed: boolean;
}

/** Undefined: another program ran the hook, or the input is no payload of Claude Code. Then nothing is done. */
function decode(event: HookEvent, input: Result<string>, configDir: string | undefined): Decoded | undefined {
  const json = input.ok ? parseJson(input.value) : input;
  if (!json.ok) return { payload: json, missed: false };
  const path = checkSessionPath(json.value, configDir);
  // An input that is no JSON object says nothing about its caller.
  if (!path.ok) return { payload: path, missed: false };
  const source = path.value;
  if (source.kind !== 'absent') {
    return source.kind === 'claude-code' ? { payload: parseHookPayload(json.value), missed: false } : undefined;
  }
  const payload = parseHookPayload(source.rest);
  return payload.ok && payload.value.hook_event_name === event ? { payload, missed: true } : undefined;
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
  const decoded = decode(event, input, deps.configDir);
  if (decoded === undefined) return undefined;
  const { payload, missed } = decoded;
  const project = payload.ok ? deps.resolveProject(dir, payload.value) : deps.resolveProject(dir);
  if (!project.ok) return undefined;
  const consent = readConsent(project.value, deps.consentPath);
  if (consent?.id === null || (consent === undefined && isManagedProject(project.value))) return undefined;
  if (!payload.ok || payload.value.hook_event_name !== event) {
    report(deps, project.value, NAMES.archiveDir, payload.ok ? 'BAD_INPUT' : payload.error.code);
    return undefined;
  }

  if (missed) {
    deps.countMiss(project.value);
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

/** The last guard of a hook process: work that does not end in time ends the process with no output. */
function watched<T>(work: Promise<T>): Promise<T> {
  const handlerCount = registry.reduce((sum, entry) => sum + entry.handlers.length, 0);
  // Allow one extra budget for logs and dispatch.
  const watchdog = setTimeout(() => process.exit(0), (handlerCount + 1) * HANDLER_BUDGET_MS).unref();
  return work.finally(() => clearTimeout(watchdog));
}

export function runHook(event: string | undefined, input: Result<string>): Promise<string | undefined> {
  return watched(dispatchHook(event, input, process.env[NAMES.claudeProjectDirEnv], {
    registry, consentPath: process.env[NAMES.consentFileEnv], configDir: process.env[NAMES.claudeConfigDirEnv],
    resolveProject: (dir, payload) => resolveHookProject(dir, payload, process.env[NAMES.claudeConfigDirEnv], event),
    logError: logHookError, countMiss: countHookMiss,
  }));
}

/** What the start hook in another agent needs from its caller. The bin passes the real process; a test passes its own. */
export interface AgentHookContext extends AgentStartOptions {
  /** The text for the start of a session. */
  readonly lessons?: (p: ProjectRef, env: NodeJS.ProcessEnv) => string | undefined;
}

type StartForm = (text: string) => string;

const additionalContext: StartForm = text =>
  `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } })}\n`;

/** How each agent takes the text of a start hook. An agent with no form here gets no text. */
const START_FORMS: Readonly<Record<string, StartForm>> = Object.freeze({
  'qwen-code': additionalContext, 'gemini-cli': additionalContext,
});

/**
 * The lessons in the form of the agent. A failure gives no text, so that the output is never a part of one. A project
 * that stops being served during the load gives none either.
 */
async function startText(
  agent: string, { p, served }: Pick<AgentStart, 'p' | 'served'>, { env, lessons }: AgentHookContext,
): Promise<string | undefined> {
  const form = Object.hasOwn(START_FORMS, agent) ? START_FORMS[agent] : undefined;
  if (form === undefined) return undefined;
  try {
    // Loaded at the first use: only this form of the hook asks curation for the lessons.
    const read = lessons ?? (await import('@dean0x/curation')).sessionLessons;
    const text = read(p, env);
    return text === undefined || text === '' || !served() ? undefined : form(text);
  } catch {
    return undefined;
  }
}

async function dispatchAgentHook(
  agent: string, input: Result<string>, give: (text: string) => Promise<void>, context: AgentHookContext,
): Promise<void> {
  const start = openAgentStart(agent, input, context);
  if (!start.ok) return;
  const text = start.value.loadsText ? await startText(agent, start.value, context) : undefined;
  // The text is out before the worker starts, so a start that blocks or throws loses none of it.
  if (text !== undefined) await give(text);
  try {
    start.value.wake();
  } catch {
    // A worker that does not start is left to the next start.
  }
}

/**
 * `hook SessionStart --agent <key>`: the start hook in another agent. `give` writes the text for the session. The hook
 * never reports why it gives nothing.
 */
export function runAgentHook(
  agent: string, input: Result<string>, give: (text: string) => Promise<void>,
  context: AgentHookContext = { env: process.env, cwd: () => process.cwd(), entry: process.argv[1] },
): Promise<void> {
  return watched(dispatchAgentHook(agent, input, give, context));
}
