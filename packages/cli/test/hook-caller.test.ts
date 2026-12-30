import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject } from '@internal/archive';
import { HOOK_EVENTS, NAMES, ok } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { describe, expect, it, vi } from 'vitest';
import { initializedRoot, PROJECT_ID, unwrap } from '../../../tests/helpers/archive-project.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { HOOK_ENTRY_LIMIT_MS, slowGitPath } from '../../../tests/helpers/slow-git.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { dispatchHook } from '../src/hook.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const clean = { kind: 'clean', status: 0, stdout: '', stderr: '' };
const CONSENT_ID = 'a'.repeat(32);

/** A project with a live worker id, so that no hook of a test starts a worker. */
function project(managed: boolean, variable = true) {
  const root = initializedRoot(true);
  const archive = join(root, NAMES.dataDir, NAMES.archiveDir);
  const consent = join(root, 'fixture-consent.json');
  writeFileSync(consent, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
    [join(root, NAMES.gitDir)]: { state: 'on', id: CONSENT_ID, at: '2000-01-01T00:00:00.000Z' },
  } }), { mode: 0o600 });
  writeFileSync(join(archive, NAMES.workerPid), JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [NAMES.claudeProjectDirEnv]: variable ? root : undefined,
    [NAMES.consentFileEnv]: managed ? consent : undefined,
  };
  const hook = (event: string, input: string, over: NodeJS.ProcessEnv = {}) =>
    spawnWithStdin(process.execPath, ['--no-experimental-sqlite', bin, 'hook', event], { input, env: { ...env, ...over } });
  /** Every file and folder that a hook made. */
  const made = () => readdirSync(archive).filter(name => name !== NAMES.workerPid).sort();
  return { root, archive, hook, made };
}

const claude = (event: HookEvent, more: Readonly<Record<string, unknown>> = {}) => JSON.stringify({
  hook_event_name: event, session_id: PROJECT_ID, ...(event === 'SessionStart' ? { source: 'startup' } : {}),
  transcript_path: transcriptPath(), ...more,
});

/** Invented payloads in the forms of other programs that run the hooks in the settings of Claude Code. */
function otherPrograms(event: 'SessionStart' | 'Stop', root: string): Readonly<Record<string, object>> {
  const home = homedir();
  const common = { hook_event_name: event, session_id: PROJECT_ID, cwd: root, ...(event === 'SessionStart' ? { source: 'startup' } : {}) };
  return {
    'Copilot CLI': { ...common, timestamp: '2026-12-01T00:00:00.000Z', transcript_path: join(home, '.copilot', 'session-state', PROJECT_ID, 'events.jsonl') },
    Codex: {
      ...common, turn_id: 'turn-1', model: 'invented-model',
      transcript_path: join(home, '.codex', 'sessions', '2026', '12', '01', `rollout-2026-12-01T00-00-00-${PROJECT_ID}.jsonl`),
    },
    'Qwen Code': { ...common, transcript_path: join(home, '.qwen', 'projects', '-invented-project', 'chats', `${PROJECT_ID}.jsonl`) },
    'Gemini CLI': { ...common, transcript_path: join(home, '.gemini', 'tmp', 'invented', 'chats', 'session-2026-12-01T00-00.json') },
    Cursor: {
      hook_event_name: event === 'Stop' ? 'stop' : 'sessionStart', conversation_id: PROJECT_ID, generation_id: 'invented',
      workspace_roots: [root], transcript_path: null,
    },
    Droid: { ...common, permission_mode: 'off', transcript_path: join(home, '.factory', 'sessions', '-invented-project', `${PROJECT_ID}.jsonl`) },
  };
}

describe.each([
  ['stand-alone', false], ['managed', true],
])('a payload of another program in a %s project', (_mode, managed) => {
  it.each([
    ['with', true], ['without', false],
  ])('does nothing %s the project variable', (_name, variable) => {
    const { root, hook, made } = project(managed, variable);

    for (const event of ['SessionStart', 'Stop'] as const) {
      for (const [program, payload] of Object.entries(otherPrograms(event, root))) {
        expect(hook(event, JSON.stringify(payload)), `${program} ${event}`).toMatchObject(clean);
        expect(made(), `${program} ${event}`).toEqual([]);
      }
    }
  });

  it('does work for the payload of Claude Code', () => {
    const { archive, hook, made } = project(managed);

    expect(hook('SessionStart', claude('SessionStart'))).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
    expect(made()).toEqual(managed ? [NAMES.marksDir, NAMES.queueDir] : [NAMES.queueDir]);
    expect(readdirSync(join(archive, NAMES.queueDir))).toHaveLength(1);
  });
});

/** A payload that is equal to the one of Claude Code in all fields, with no session path. */
const noPath = (event: HookEvent, form: 'absent' | 'null', more: Readonly<Record<string, unknown>> = {}) => JSON.stringify({
  hook_event_name: event, session_id: PROJECT_ID, ...(event === 'SessionStart' ? { source: 'startup' } : {}),
  ...(event === 'SubagentStop' ? { agent_id: 'a1' } : {}), ...(form === 'null' ? { transcript_path: null } : {}), ...more,
});

const missCount = (archive: string): unknown =>
  (JSON.parse(readFileSync(join(archive, NAMES.hookMisses), 'utf8')) as { count: unknown }).count;

describe('an event with no session path', () => {
  it.each(HOOK_EVENTS)('is counted, and nothing else is done: %s', event => {
    for (const form of ['absent', 'null'] as const) {
      const { archive, hook, made } = project(false);

      expect(hook(event, noPath(event, form)), form).toMatchObject(clean);
      expect(made(), form).toEqual([NAMES.hookMisses]);
      expect(missCount(archive), form).toBe(1);
    }
  });

  it('is counted each time in a managed project with consent and no mark', () => {
    const { archive, hook, made } = project(true);

    expect(hook('Stop', noPath('Stop', 'absent'))).toMatchObject(clean);
    expect(hook('SessionStart', noPath('SessionStart', 'null'))).toMatchObject(clean);
    expect(made()).toEqual([NAMES.hookMisses]);
    expect(missCount(archive)).toBe(2);
  });

  it.each([
    ['another field is wrong', noPath('Stop', 'absent', { session_id: 'not-a-session' })],
    ['the event is another one', noPath('SessionEnd', 'null')],
  ])('is not counted when %s', (_name, input) => {
    const { hook, made } = project(false);

    expect(hook('Stop', input)).toMatchObject(clean);
    expect(made()).toEqual([]);
  });

  it('is not counted when the consent of the project is off', () => {
    const { root, hook, made } = project(true);
    writeFileSync(join(root, 'fixture-consent.json'), JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
      [join(root, NAMES.gitDir)]: { state: 'off', id: CONSENT_ID, at: '2000-01-01T00:00:00.000Z' },
    } }), { mode: 0o600 });

    expect(hook('Stop', noPath('Stop', 'absent'))).toMatchObject(clean);
    expect(made()).toEqual([]);
  });

  it('is not counted in a managed project that has no consent file', () => {
    const { root, hook, made } = project(false);
    const record = join(root, NAMES.dataDir, NAMES.project);
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')) as object, managed: true }));

    expect(hook('Stop', noPath('Stop', 'absent'))).toMatchObject(clean);
    expect(made()).toEqual([]);
  });

  it('is not counted with no project', () => {
    const { hook, made } = project(false, false);

    expect(hook('Stop', noPath('Stop', 'absent'))).toMatchObject(clean);
    expect(made()).toEqual([]);
  });
});

it('writes no log line when the path fails the check and another field is wrong too', () => {
  const { hook, made } = project(false);
  const input = claude('Stop', { session_id: 'not-a-session', agent_id: 5, transcript_path: '/elsewhere/a.jsonl' });

  expect(hook('Stop', input)).toMatchObject(clean);
  expect(made()).toEqual([]);
});

it.each([
  ['the path is right and a field is wrong', claude('Stop', { session_id: 'not-a-session' })],
  ['the input is a list', '[{"transcript_path":"/elsewhere/a.jsonl"}]'],
])('logs BAD_INPUT when %s', (_name, input) => {
  const { archive, hook } = project(false);

  expect(hook('Stop', input)).toMatchObject(clean);
  expect(readFileSync(join(archive, NAMES.errorLog), 'utf8')).toBe('{"code":"BAD_INPUT"}\n');
});

it('takes the config folder from CLAUDE_CONFIG_DIR', () => {
  const { hook, made } = project(false);
  const config = join(homedir(), 'moved-config');
  const moved = { [NAMES.claudeConfigDirEnv]: `${config}/` };

  expect(hook('Stop', claude('Stop'), moved)).toMatchObject(clean);
  expect(made()).toEqual([]);
  expect(hook('Stop', claude('Stop', { transcript_path: transcriptPath(PROJECT_ID, config) }), moved)).toMatchObject(clean);
  expect(made()).toEqual([NAMES.queueDir]);
});

describe.each([
  ['stand-alone', false], ['managed', true],
])('a slow Git in a %s project', (_mode, managed) => {
  it('does not cost a session its start, and another event waits one second', () => {
    const PATH = slowGitPath(1.5);
    const { hook, made } = project(managed);

    expect(hook('Stop', claude('Stop'), { PATH })).toMatchObject(clean);
    expect(made()).toEqual([]);
    const start = hook('SessionStart', claude('SessionStart'), { PATH });
    expect(start).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
    expect(start.kind === 'clean' ? start.stdout : '').toContain('"hookEventName":"SessionStart"');
    expect(made()).toEqual(managed ? [NAMES.marksDir, NAMES.queueDir] : [NAMES.queueDir]);
  });
});

it('ends a session start with no output, in the time of its entry, when Git hangs', async () => {
  const PATH = slowGitPath(null);
  const { hook, made } = project(false);
  const elapsed = await bestOf(HOOK_ENTRY_LIMIT_MS, () => {
    const start = performance.now();
    expect(hook('SessionStart', claude('SessionStart'), { PATH })).toMatchObject(clean);
    return performance.now() - start;
  });
  expect(elapsed).toBeLessThan(HOOK_ENTRY_LIMIT_MS);
  expect(made()).toEqual([]);
});

it('checks the path before it resolves the project', async () => {
  const resolved = unwrap(checkActiveProject(initializedRoot()));
  const deps = { registry: [], resolveProject: vi.fn(() => ok(resolved)), logError: vi.fn(), countMiss: vi.fn() };
  const input = ok(claude('Stop', { transcript_path: '/elsewhere/a.jsonl' }));

  expect(await dispatchHook('Stop', input, resolved.root, deps)).toBeUndefined();
  expect(deps.resolveProject).not.toHaveBeenCalled();
});
