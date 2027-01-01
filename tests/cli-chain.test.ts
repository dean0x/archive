import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { checkActiveProject } from '@internal/archive';
import { HOOK_EVENTS, NAMES, parseSessionId } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { DEVFLOW_DIR } from '../packages/curation/src/core/devflow-config.js';
import { HINT_FILE, INDEX_FILE, encodeIndexFile } from '../packages/curation/src/core/hook-files.js';
import { CONTEXT_FRAME } from '../packages/curation/src/core/render.js';
import type { ShellResult } from '../packages/curation/src/core/errors.js';
import { parseItemId } from '../packages/curation/src/core/schema.js';
import { closeStore, openStore } from '../packages/curation/src/shell/db.js';
import { commitPlan } from '../packages/curation/src/shell/store.js';
import { writeGuarded } from '../packages/curation/src/shell/guarded-file.js';
import { archive } from '../packages/curation/src/shell/ports.js';
import { PROJECT_ID, emptyRoot, unwrap } from './helpers/archive-project.js';
import { transcriptPath } from './helpers/claude-payload.js';
import { envWithoutClaude, useFakeClaude } from './helpers/fake-claude.js';
import { spawnWithStdin } from './helpers/spawn.js';
import { snapshot } from './helpers/tree-snapshot.js';
import { turn, writeSession } from './helpers/worker-fixture.js';

// The curation chain through the built bin, on temporary projects with a fake home and the fake `claude`: init, the
// hook, the curation commands and the purge. Each step is a real process, as the settings of a project start it.

const bin = fileURLToPath(new URL('../packages/cli/dist/bin.js', import.meta.url));
const WAIT_STEP_MS = 50;
const WAIT_STEPS = 200;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
const fakeClaude = useFakeClaude();

function fresh(git: boolean): string {
  const root = emptyRoot(git);
  roots.push(root);
  return root;
}

interface RunOptions {
  readonly input?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly flags?: readonly string[];
}

/** Run the built bin the way a terminal or a hook does. A harness error fails the test. */
function run(cwd: string, args: readonly string[], options: RunOptions = {}) {
  const verdict = spawnWithStdin(process.execPath, [...(options.flags ?? ['--disable-warning=ExperimentalWarning']), bin, ...args], {
    input: options.input ?? '', cwd, env: options.env ?? process.env,
  });
  if (verdict.kind === 'harness-error') throw verdict.error;
  return verdict;
}

/** A hook start of Claude Code: the event on stdin, the project folder in the environment, and no SQLite in the process. */
function hook(root: string, event: string, extra: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) {
  const input = JSON.stringify({
    hook_event_name: event, session_id: PROJECT_ID, agent_id: null, transcript_path: transcriptPath(), ...extra,
  });
  return run(root, ['hook', event], {
    input, flags: ['--no-experimental-sqlite'], env: { ...process.env, [NAMES.claudeProjectDirEnv]: root, ...env },
  });
}

/** Poll a condition at a fixed step, at most `WAIT_STEPS` times. */
async function waitFor(done: () => boolean): Promise<boolean> {
  for (let step = 0; step < WAIT_STEPS; step += 1) {
    if (done()) return true;
    await new Promise(resolve => setTimeout(resolve, WAIT_STEP_MS));
  }
  return done();
}

const dataPath = (root: string, ...parts: string[]) => existsSync(join(root, NAMES.gitDir))
  ? join(root, NAMES.gitDir, NAMES.gitStoreDir, ...parts) : join(root, NAMES.dataDir, ...parts);
const curationPath = (root: string, ...parts: string[]) => dataPath(root, NAMES.curationDir, ...parts);
const settingsPath = (root: string) => join(root, NAMES.claudeDir, NAMES.settingsLocal);
const curationRecords = (root: string) => readdirSync(join(root, NAMES.gitDir)).filter(name => name.startsWith(NAMES.anchorPrefix) && name.includes(NAMES.curationDir));

/** Without a transcript, the archive keeps a session start in its queue for a later capture. */
const writeTranscript = (root: string): string => writeSession(root, PROJECT_ID, turn(root, 1));

/** The archive capture worker has gone: its pid file is absent and its queue is empty. */
function archiveIdle(root: string): boolean {
  const queue = dataPath(root, NAMES.archiveDir, NAMES.queueDir);
  return !existsSync(dataPath(root, NAMES.archiveDir, NAMES.workerPid)) && (!existsSync(queue) || readdirSync(queue).length === 0);
}

/** What keeps the archive from idle, for a failed wait: the pid file, the names in the queue and the error log. */
function archiveLeftovers(root: string): string {
  const path = (name: string): string => dataPath(root, NAMES.archiveDir, name);
  return JSON.stringify({
    worker: existsSync(path(NAMES.workerPid)),
    queue: existsSync(path(NAMES.queueDir)) ? readdirSync(path(NAMES.queueDir)) : [],
    errors: existsSync(path(NAMES.errorLog)) ? readFileSync(path(NAMES.errorLog), 'utf8') : '',
  });
}

/** The curation worker has run once and given its claim back: the spawn stamp moved and no claim row is left. */
function curationWorkerDone(root: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(curationPath(root, 'curation.db'), { readOnly: true });
    const stamp = db.prepare('SELECT spawn_stamp_ms AS ms FROM budgets').get();
    const claims = db.prepare('SELECT count(*) AS n FROM claims').get();
    return Number(stamp?.['ms']) > 0 && Number(claims?.['n']) === 0;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/**
 * What a failed wait for the curation worker needs to show. A hook writes the hint just before it starts the worker, so
 * no hint means that no worker started. The log holds codes only.
 */
function curationLeftovers(root: string): string {
  const path = (name: string): string => curationPath(root, name);
  let rows: unknown;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path('curation.db'), { readOnly: true });
    rows = {
      budgets: db.prepare('SELECT * FROM budgets').all(),
      claims: db.prepare('SELECT pid, claimed_ms, heartbeat_ms FROM claims').all(),
    };
  } catch (cause) {
    rows = String(cause);
  } finally {
    db?.close();
  }
  return JSON.stringify({
    hint: existsSync(path(HINT_FILE)) ? readFileSync(path(HINT_FILE), 'utf8') : 'absent: no worker started',
    files: existsSync(curationPath(root)) ? readdirSync(curationPath(root)) : [],
    errors: existsSync(path(NAMES.errorLog)) ? readFileSync(path(NAMES.errorLog), 'utf8') : '',
    rows,
  });
}

const INDEX_TEXT = `${CONTEXT_FRAME}lesson: Line one`;

/**
 * The context that a session start gives, or '' when it gives none. The cli joins the context of each module with a
 * line break, and the archive context comes first.
 */
function contextOf(stdout: string): string {
  if (stdout === '') return '';
  return (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
}

/** The index file as a writer of curation makes it, for the project that `init` made. */
function writeIndexFile(root: string): void {
  const project = unwrap(checkActiveProject(root));
  const bytes = unwrap(encodeIndexFile({
    project: project.projectId, generation: 1, revision: 1, text: INDEX_TEXT,
    items: [{ id: shellValue(parseItemId('line-123456789abc')), title: 'Line title', body: 'Line body', why: 'Line reason' }],
  }));
  unwrap(writeGuarded(project, INDEX_FILE, bytes, { archive }));
}

/** The events with a hook entry in the settings of the project, sorted. With no settings file there is none. */
function hooksOf(root: string): readonly string[] {
  if (!existsSync(settingsPath(root))) return [];
  const settings = JSON.parse(readFileSync(settingsPath(root), 'utf8')) as { hooks?: Record<string, unknown> };
  return Object.keys(settings.hooks ?? {}).sort();
}

const holdsGit =(folder: string): boolean => folder !== '' && existsSync(join(folder, 'git'));

/**
 * The env of this process with no `claude` on the search path and a `git` that works. The folders that hold no `claude`
 * stay, so the git of the runner stays. If git and `claude` share one folder, that folder goes and a new folder with only
 * a link to the git takes its place.
 */
function envWithoutClaudeKeepingGit(): NodeJS.ProcessEnv {
  const env = envWithoutClaude();
  const kept = (env['PATH'] ?? '').split(delimiter);
  const original = (process.env['PATH'] ?? '').split(delimiter).find(holdsGit);
  if (kept.some(holdsGit) || original === undefined) return env;
  const link = realpathSync(mkdtempSync(join(homedir(), 'git-link-')));
  roots.push(link);
  symlinkSync(join(original, 'git'), join(link, 'git'));
  return { ...env, PATH: [...kept, link].join(delimiter) };
}

// TP-115, TP-133, TP-165
it('runs init, the hook, curation status and uninstall --purge through the bin, and leaves no curation folder', async () => {
  const root = fresh(true);
  const init = run(root, ['init']);
  expect(init).toMatchObject({ kind: 'clean', status: 0, stdout: 'initialized\n', stderr: '' });
  expect(existsSync(curationPath(root, 'curation.db'))).toBe(true);
  expect(curationRecords(root)).toHaveLength(1);

  // A hook that carries the recursion guard does nothing: it starts no worker and writes no file.
  const before = snapshot(root, [NAMES.gitDir]);
  const guarded = hook(root, 'SessionStart', { source: 'startup' }, { [NAMES.internalEnv]: '1' });
  expect(guarded).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  expect(snapshot(root, [NAMES.gitDir])).toEqual(before);

  // A session start with no index file gives no curation context. The curation handler starts its worker, which finds
  // nothing to do.
  writeTranscript(root);
  const started = hook(root, 'SessionStart', { source: 'startup' });
  expect(started).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(contextOf(started.stdout)).not.toContain(CONTEXT_FRAME);
  expect(await waitFor(() => curationWorkerDone(root)) || curationLeftovers(root)).toBe(true);
  expect(await waitFor(() => archiveIdle(root)) || archiveLeftovers(root)).toBe(true);

  const status = run(root, ['curation', 'status']);
  expect(status).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(status.stdout).toMatch(/^curation: enabled, generation 1, revision \d+\ncurator: Claude Code \(Anthropic\)\nUTC today: 0 calls, 0 tokens\nNext extract: 0 waiting characters\.\nitems: 0\n/u);
  expect(status.stdout).toContain('review due: no\n');

  const purge = run(root, ['uninstall', '--purge']);
  expect(purge).toMatchObject({ kind: 'clean', status: 0, stdout: `Remove the store ${dataPath(root)}\nuninstalled and purged\n`, stderr: '' });
  expect(existsSync(curationPath(root))).toBe(false);
  expect(existsSync(dataPath(root))).toBe(false);
  expect(curationRecords(root)).toEqual([]);
}, 80_000);

// TP-33, TP-34
it('gives the index file to a session start with the source startup and gives nothing to a resume, through the bin', async () => {
  const root = fresh(true);
  expect(run(root, ['init'])).toMatchObject({ kind: 'clean', status: 0, stdout: 'initialized\n', stderr: '' });
  writeIndexFile(root);
  expect(existsSync(curationPath(root, INDEX_FILE))).toBe(true);
  const ledger = join(root, DEVFLOW_DIR, NAMES.curationDir);
  mkdirSync(ledger, { recursive: true });
  writeFileSync(join(ledger, 'decisions.md'), 'Example old note');

  const unconsented = hook(root, 'SessionStart', { source: 'startup' }, { [NAMES.consentFileEnv]: join(root, 'absent.json') });
  expect(unconsented).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });

  writeTranscript(root);
  const started = hook(root, 'SessionStart', { source: 'startup' });
  expect(started).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(started.stdout).toMatch(/^\{"hookSpecificOutput":\{"hookEventName":"SessionStart",/u);
  const text = contextOf(started.stdout);
  expect(text).toContain(`To search notes, run: '${process.execPath}' '${realpathSync(bin)}' notes\nlesson: Line one`);
  expect(text.split(CONTEXT_FRAME)).toHaveLength(2);

  // The worker that the start launched may refresh the index file. Let it finish, then write the file again.
  expect(await waitFor(() => curationWorkerDone(root)) || curationLeftovers(root)).toBe(true);
  expect(await waitFor(() => archiveIdle(root)) || archiveLeftovers(root)).toBe(true);
  writeIndexFile(root);
  expect(existsSync(curationPath(root, INDEX_FILE))).toBe(true);

  const resumed = hook(root, 'SessionStart', { source: 'resume' });
  expect(resumed).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(contextOf(resumed.stdout)).not.toContain(CONTEXT_FRAME);

  expect(await waitFor(() => archiveIdle(root)) || archiveLeftovers(root)).toBe(true);
  expect(run(root, ['uninstall', '--purge'])).toMatchObject({ kind: 'clean', status: 0, stdout: `Remove the store ${dataPath(root)}\nuninstalled and purged\n`, stderr: '' });
}, 80_000);

// TP-115
it('reports a project with no store as not installed, and refuses an unknown subcommand and a project that is not active', () => {
  const plain = fresh(false);
  expect(run(plain, ['init'])).toMatchObject({ kind: 'clean', stdout: 'initialized\n' });
  expect(existsSync(curationPath(plain))).toBe(false);

  expect(run(plain, ['curation', 'status'])).toMatchObject({ kind: 'clean', status: 0, stdout: 'curation: not installed\n', stderr: '' });
  const unknown = run(plain, ['curation', 'unknown']);
  expect(unknown).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
  expect(unknown.stderr).toMatch(/^BAD_INPUT: [^\n]+\n$/u);
  const none = run(fresh(true), ['curation', 'status']);
  expect(none).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
  expect(none.stderr).toMatch(/^NOT_ACTIVE: [^\n]+\n$/u);
}, 50_000);

// TP-138
it('stops init at a refusal of the archive before any curation file, and a later init installs curation', () => {
  const root = fresh(true);
  mkdirSync(join(root, NAMES.claudeDir));
  writeFileSync(settingsPath(root), '{"broken":', { mode: 0o600 });
  const before = snapshot(root, [NAMES.gitDir]);

  const refused = run(root, ['init']);

  expect(refused).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
  expect(refused.stderr).toMatch(/^SETTINGS_UNPARSABLE: /u);
  expect(snapshot(root, [NAMES.gitDir])).toEqual(before);
  expect(curationRecords(root)).toEqual([]);

  rmSync(settingsPath(root));
  expect(run(root, ['init'])).toMatchObject({ kind: 'clean', stdout: 'initialized\n' });
  expect(existsSync(curationPath(root, 'curation.db'))).toBe(true);
  expect(curationRecords(root)).toHaveLength(1);
});

// TP-138
it('stops init at a refusal of the curation install before any hook entry, and a later init completes', () => {
  const root = fresh(true);
  // The curation install refuses a program that the group can write.
  const program = join(fakeClaude().dir, 'claude');
  chmodSync(program, 0o775);
  try {
    const refused = run(root, ['init']);

    expect(refused).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
    expect(refused.stderr).toMatch(/^UNTRUSTED_FILE: /u);
  } finally {
    chmodSync(program, 0o755);
  }
  expect(existsSync(curationPath(root))).toBe(false);
  expect(curationRecords(root)).toEqual([]);
  expect(hooksOf(root)).toEqual([]);

  expect(run(root, ['init'])).toMatchObject({ kind: 'clean', stdout: 'initialized\n' });
  expect(hooksOf(root)).toEqual([...HOOK_EVENTS].sort());
  expect(existsSync(curationPath(root, 'curation.db'))).toBe(true);
  expect(run(root, ['init'])).toMatchObject({ kind: 'clean', stdout: 'already initialized\n' });
}, 40_000);

it('completes init with no claude, says that the lessons wait, and takes claude at a later init', () => {
  const root = fresh(true);
  const init = run(root, ['init'], { env: envWithoutClaudeKeepingGit() });

  expect(init).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(init.stdout).toMatch(/^initialized\nLessons will use Claude Code \(Anthropic\) when it is signed in\.\n/u);
  expect(hooksOf(root)).toEqual([...HOOK_EVENTS].sort());
  expect(existsSync(curationPath(root, 'curation.db'))).toBe(true);
  const waits = run(root, ['curation', 'status']).stdout;
  expect(waits).toContain('\ncurator: none yet. Lessons wait for Claude Code (Anthropic) to be signed in.\n');

  expect(run(root, ['init'])).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(run(root, ['curation', 'status']).stdout).toContain('\ncurator: Claude Code (Anthropic)\n');
}, 40_000);

// The cli bundle puts the archive match worker and the curation match worker in one folder. The curation scan must start
// its own worker: the archive worker has another protocol, so with it each scan of curation ends as not complete.
it('finds a curation item with forget --match through the bin, and the scan is complete', () => {
  const root = fresh(true);
  expect(run(root, ['init'])).toMatchObject({ kind: 'clean', status: 0, stdout: 'initialized\n', stderr: '' });
  const marker = ['zq', 'match', 'marker', '41c7'].join('-');
  const id = shellValue(parseItemId('match-item-abc123def456'));
  const session = unwrap(parseSessionId(PROJECT_ID));
  const project = unwrap(checkActiveProject(root));
  const deadline = { remainingMs: () => 2_000 };
  const store = shellValue(openStore(project, { deadline, archive }));
  try {
    const item = {
      id, state: 'candidate' as const, pinned: false, createdAtMs: 1, activeSinceMs: 1, sources: [{ sessionId: session, gone: false }],
      fields: { type: 'lesson' as const, title: 'Title', line: 'Line.', body: `Body ${marker}.`, why: 'Why.' },
    };
    shellValue(commitPlan(store, { nowMs: 10, guard: { generation: 1 }, items: [{ kind: 'put', item, evidence: [{ sessionId: session, seq: 1 }] }] }, deadline));
  } finally {
    closeStore(store);
  }

  const found = run(root, ['forget', '--match', marker]);
  expect(found).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(found.stdout.split('\n')).toContain(`item ${id}`);
}, 30_000);

/** The value of a curation result. A refusal fails the test with its code. */
function shellValue<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}
