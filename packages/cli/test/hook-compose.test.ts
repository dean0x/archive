import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkActiveProject } from '@internal/archive';
import { NAMES, err, ok, parseHookPayload } from '@internal/contract';
import type { HookHandler } from '@internal/contract';
import { expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { HANDLER_BUDGET_MS, dispatchHook } from '../src/hook.js';
import { buildFixtureHook, runFixtureHook } from './fixtures/hook-process.js';

const payload = unwrap(parseHookPayload({ hook_event_name: 'SessionStart', session_id: '12345678-1234-4234-8234-123456789abc' }));
const project = unwrap(checkActiveProject(initializedRoot()));
const input = ok(JSON.stringify(payload));

function setup(archive: HookHandler, curation: HookHandler) {
  const resolveProject = vi.fn(() => ok(project));
  const logError = vi.fn();
  const registry = [
    { name: NAMES.archiveDir, handlers: [archive] },
    { name: NAMES.curationDir, handlers: [curation] },
  ];
  return { registry, resolveProject, logError };
}

it('resolves the session project once and joins context in registry order', async () => {
  const archive = vi.fn(() => ok({ additionalContext: 'first' }));
  const curation = vi.fn(() => ok({ additionalContext: 'second' }));
  const deps = setup(archive, curation);
  const output = await dispatchHook('SessionStart', input, project.root, deps);

  expect(deps.resolveProject.mock.calls).toEqual([[project.root, payload]]);
  expect(archive).toHaveBeenCalledWith('SessionStart', payload, project, HANDLER_BUDGET_MS);
  expect(curation).toHaveBeenCalledWith('SessionStart', payload, project, HANDLER_BUDGET_MS);
  expect(output).toBe(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'first\nsecond' } })}\n`);
});

it('writes both handler results to stdout once, with archive first', async () => {
  const root = initializedRoot();
  const bin = await buildFixtureHook();
  const stdout = `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'first\nsecond' } })}\n`;
  expect(runFixtureHook(bin, root, 'SessionStart', 'compose')).toMatchObject({ kind: 'clean', status: 0, stdout, stderr: '' });
  expect(readFileSync(join(root, 'fixture-handlers'), 'utf8')).toBe(`${NAMES.archiveDir}\n${NAMES.curationDir}\n`);
  expect(readFileSync(join(root, 'fixture-stdout'), 'utf8')).toBe(`${JSON.stringify(stdout)}\n`);
});

it('logs a Result failure and a throw without their messages', async () => {
  const deps = setup(() => err('IO_ERROR'), () => { throw new Error('private detail'); });
  expect(await dispatchHook('SessionStart', input, project.root, deps)).toBeUndefined();
  expect(deps.logError.mock.calls).toEqual([
    [project, { code: 'IO_ERROR', sessionId: payload.session_id }, NAMES.archiveDir],
    [project, { code: 'INTERNAL', sessionId: payload.session_id }, NAMES.curationDir],
  ]);
});

it('keeps the next handler result after a throw and a log failure', async () => {
  const deps = setup(() => { throw new Error('private detail'); }, () => ok({ additionalContext: 'next' }));
  deps.logError.mockImplementation(() => { throw new Error('log write failed'); });
  expect(await dispatchHook('SessionStart', input, project.root, deps)).toContain('next');
});

it('isolates an unreadable handler result from the next handler', async () => {
  const unreadable: HookHandler = () => ok({ get additionalContext(): string { throw new Error('private detail'); } });
  const deps = setup(unreadable, () => ok({ additionalContext: 'next' }));
  expect(await dispatchHook('SessionStart', input, project.root, deps)).toContain('next');
  expect(deps.logError).toHaveBeenCalledWith(project, { code: 'INTERNAL', sessionId: payload.session_id }, NAMES.archiveDir);
});

it('does not let a handler change the session for the next handler', async () => {
  const deps = setup((_event, data) => {
    Reflect.set(data, 'session_id', 'other');
    return ok({});
  }, (_event, data) => ok({ additionalContext: data.session_id }));
  expect(await dispatchHook('SessionStart', input, project.root, deps)).toContain(payload.session_id);
});

it('keeps prior context after a handler exceeds its budget', async () => {
  vi.useFakeTimers();
  try {
    // Model a handler whose promise never settles.
    const hanging = (() => new Promise(() => undefined)) as unknown as HookHandler;
    const deps = setup(() => ok({ additionalContext: 'first' }), hanging);
    const output = dispatchHook('SessionStart', input, project.root, deps);
    await vi.advanceTimersByTimeAsync(HANDLER_BUDGET_MS);
    expect(await output).toContain('first');
    expect(deps.logError).toHaveBeenCalledWith(project, { code: 'INTERNAL', sessionId: payload.session_id }, NAMES.curationDir);
  } finally {
    vi.useRealTimers();
  }
});

it('accepts an ok result that arrives after the budget and logs no error for it', async () => {
  // A synchronous handler cannot be stopped. A good result that it returns late is still a good result.
  const slow: HookHandler = () => {
    const end = performance.now() + HANDLER_BUDGET_MS + 20;
    while (performance.now() < end) {
      // Hold the thread until the budget is spent.
    }
    return ok({ additionalContext: 'late' });
  };
  const deps = setup(slow, () => ok({}));
  expect(await dispatchHook('SessionStart', input, project.root, deps)).toContain('late');
  expect(deps.logError).not.toHaveBeenCalled();
});

it('does not dispatch a payload for a different event', async () => {
  const handler = vi.fn(() => ok({}));
  const deps = setup(handler, handler);
  expect(await dispatchHook('Stop', input, project.root, deps)).toBeUndefined();
  expect(handler).not.toHaveBeenCalled();
  expect(deps.logError).toHaveBeenCalledWith(project, { code: 'BAD_INPUT' }, NAMES.archiveDir);
});
