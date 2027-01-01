import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOOK_EVENTS, NAMES, err, ok, parseAgentKey } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_ONLY, fixedTable } from '../../../tests/helpers/agent-table.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION, fixtureBatch, sideBatch } from '../../../tests/helpers/capture-batch.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { toolTableOf } from '../src/agents/tools.js';
import { redactText } from '../src/redact/engine.js';
import { rerunRedaction } from '../src/redact/rerun.js';
import { RULESET_VERSION } from '../src/redact/rules.js';
import { findHeader, writeHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { appendTombstone } from '../src/store/tombstones.js';
import { writeBatch } from '../src/store/writer.js';
import { installFakeClaude } from '../../../tests/helpers/fake-claude.js';
import type { FakeClaude } from '../../../tests/helpers/fake-claude.js';
import { appendSourceFile, jsonl, userEntry } from '../../../tests/helpers/transcript.js';
import { queue, runWorker, runWorkerOk, testSourceRoot, turn, workerEnv, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { fixtureState, writeFixtureState } from '../../../tests/helpers/record-fixture.js';
import { knownSessions } from '../src/capture/catchup.js';
import type { WorkerOptions } from '../src/capture/worker.js';
import { CAPTURE_HOLD_MS } from '../src/deadline.js';
import { logError } from '../src/errlog.js';
import { archivePath } from '../src/guards.js';
import { doctor } from '../src/install/doctor.js';
import type { DoctorOptions } from '../src/install/doctor.js';
import { hookCommand, hookSpecs } from '../src/install/hook-command.js';
import { installHooks } from '../src/install/install.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { fileURLToPath } from 'node:url';
import { registerMcp } from '../src/install/mcp-register.js';
import { writeProjectMode } from '../src/install/project-mode.js';
import { mergeSettings } from '../src/install/settings-file.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import * as launched from '../src/install/launch.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { writeCache } from '../src/agents/cache.js';
import type { CacheEntry } from '../src/agents/cache.js';

let p: ProjectRef;
const folders: string[] = [];
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => {
  rmSync(p.root, { recursive: true });
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const entry = (): string => {
  const folder = join(homedir(), `doctor-entry-${folders.length}`);
  mkdirSync(folder, { recursive: true });
  folders.push(folder);
  const file = join(folder, 'bin.js');
  writeFileSync(file, '');
  return file;
};

const NODE = '/usr/local/bin/node';
const options = (extra: Partial<DoctorOptions> = {}): DoctorOptions => ({
  probe: () => ok(undefined), env: { HOME: homedir() }, node: NODE, entry: entry(), ...extra,
});

const report = (extra?: Partial<DoctorOptions>) => unwrap(doctor(p, options(extra)));
const archiveFile = (name: string) => join(p.root, archivePath(name));

it('reports a healthy project with a free lock and nothing to fix in the data folder', () => {
  const result = report();
  expect(result).toMatchObject({
    fts5: 'ok', lock: 'free', untrusted: [], indexToRemove: null, installLockFile: null,
    queue: { backlog: 0, overflow: false }, capture: { stale: false, uncapturedBytes: { kind: 'exact', bytes: 0 } },
  });
  expect(result.sizes.archiveBytes).toMatchObject({ kind: 'exact' });
  expect(result.sizes.archiveBytes.kind === 'unknown' ? 0 : result.sizes.archiveBytes.bytes).toBeGreaterThan(0);
});

const LEGACY_NOTE = 'This store is in the project folder. To get the new place: archive uninstall --purge, then archive init. This deletes the stored sessions.';

it('gives the store location note for an anchored legacy store', () => {
  const root = initializedRoot(true);
  folders.push(root);
  expect(unwrap(doctor(unwrap(checkActiveProject(root)), options())).storeNote).toBe(LEGACY_NOTE);
});

it('gives no store location note for a folder without Git', () => {
  expect(report().storeNote).toBeUndefined();
});

it('reports a failing FTS5 probe as FTS5_MISSING', () => {
  expect(report({ probe: () => err('FTS5_MISSING') }).fts5).toBe('FTS5_MISSING');
});

it('reports the lock as held or free and nothing more, and leaves lock.db empty', () => {
  expect(report().lock).toBe('free');
  expect(unwrap(withLock(p, 0, 2_000, () => ok(report().lock)))).toBe('held');
  expect(report().lock).toBe('free');
  expect(JSON.stringify(report())).not.toMatch(/pid|holder|owner/iu);
});

it('reports an untrusted lock.db, state.json and queue folder and a present overflow flag', () => {
  mkdirSync(archiveFile(NAMES.queueDir), { mode: 0o700 });
  writeFileSync(archiveFile(NAMES.lock), '', { mode: 0o600 });
  chmodSync(archiveFile(NAMES.lock), 0o644);
  writeFileSync(join(p.root, 'elsewhere'), '{}', { mode: 0o600 });
  symlinkSync(join(p.root, 'elsewhere'), archiveFile(NAMES.state));
  expect(report().untrusted).toEqual([`${NAMES.archiveDir}/${NAMES.lock}`, `${NAMES.archiveDir}/${NAMES.state}`]);
  rmSync(archiveFile(NAMES.lock));
  rmSync(archiveFile(NAMES.state));
  chmodSync(archiveFile(NAMES.queueDir), 0o755);
  expect(report().untrusted).toEqual([`${NAMES.archiveDir}/${NAMES.queueDir}`]);
  chmodSync(archiveFile(NAMES.queueDir), 0o700);
  writeFileSync(join(archiveFile(NAMES.queueDir), NAMES.queueOverflow), '', { mode: 0o600 });
  expect(report()).toMatchObject({ untrusted: [], queue: { backlog: 0, overflow: true } });
});

it('says in one line that the store can not be written', () => {
  const folder = join(p.root, archivePath(''));
  expect(report().storeWriteNote).toBeUndefined();
  chmodSync(folder, 0o500);
  try {
    expect(report().storeWriteNote).toBe('The store can not be written, so no new text is stored.');
  } finally {
    chmodSync(folder, 0o700);
  }
});

it('counts the folders with the temp name of this tool and says when other users can write the folder, so a purge would refuse', () => {
  expect(report().cleanup).toEqual({ tempFolders: 0, removalRefused: false });
  mkdirSync(join(p.root, `${NAMES.dataTempPrefix}0123456789ab`), { mode: 0o700 });
  mkdirSync(join(p.root, `${NAMES.dataTempPrefix}not-ours`), { mode: 0o700 });
  expect(report().cleanup).toEqual({ tempFolders: 1, removalRefused: false });
  chmodSync(p.root, 0o775);
  expect(report().cleanup.removalRefused).toBe(false);
  chmodSync(p.root, 0o777);
  expect(report().cleanup.removalRefused).toBe(true);
  chmodSync(p.root, 0o1777);
  expect(report().cleanup.removalRefused).toBe(false);
  chmodSync(p.root, 0o700);
});

it('names the current index file to remove when it fails its guard', () => {
  unwrap(writeFixtureState(p, fixtureState({ index_gen: 3 })));
  writeFileSync(archiveFile('index-3.db'), '', { mode: 0o600 });
  writeFileSync(archiveFile('index-2.db'), '', { mode: 0o600 });
  expect(report()).toMatchObject({ untrusted: [], indexToRemove: null, sizes: { indexBytes: { kind: 'exact', bytes: 0 } } });
  chmodSync(archiveFile('index-3.db'), 0o644);
  chmodSync(archiveFile('index-2.db'), 0o644);
  expect(report()).toMatchObject({ indexToRemove: 'index-3.db', untrusted: ['archive/index-2.db', 'archive/index-3.db'] });
});

it('counts the queue backlog and reports a capture as stale when nobody drains it', async () => {
  mkdirSync(archiveFile(NAMES.queueDir), { mode: 0o700 });
  writeSession(p.root, SESSION, turn(p.root, 1));
  queue(p, 'Stop', SESSION);
  expect(report()).toMatchObject({ queue: { backlog: 1 }, capture: { stale: true } });
  await runWorkerOk(p);
  expect(report()).toMatchObject({ queue: { backlog: 0 }, capture: { stale: false } });
});

it('does not report a capture as stale while the only item waits for the first cwd of its session', async () => {
  mkdirSync(archiveFile(NAMES.queueDir), { mode: 0o700 });
  writeSession(p.root, SESSION, [{ type: 'mode', mode: 'normal' }]);
  queue(p, 'SessionStart', SESSION);
  await runWorkerOk(p);
  expect(report()).toMatchObject({ queue: { backlog: 1 }, capture: { stale: false }, errorLog: { lines: 0 } });
  queue(p, 'Stop', SESSION);
  expect(report()).toMatchObject({ queue: { backlog: 2 }, capture: { stale: true } });
});

it('reports a capture as stale when a session has waited more than a day for its first cwd', () => {
  mkdirSync(archiveFile(NAMES.queueDir), { mode: 0o700 });
  writeSession(p.root, SESSION, [{ type: 'mode', mode: 'normal' }]);
  queue(p, 'SessionStart', SESSION, { queuedAt: Date.now() - 25 * 60 * 60 * 1_000 });
  expect(report()).toMatchObject({ queue: { backlog: 1 }, capture: { stale: true } });
});

it.each([
  ['no file', (): string => { testSourceRoot(); return homedir(); }],
  ['no transcript folder', (): string => join(p.root, 'no-home')],
])('does not report a capture as stale while a new session start has %s', async (_label, makeHome) => {
  mkdirSync(archiveFile(NAMES.queueDir), { mode: 0o700 });
  const home = makeHome();
  queue(p, 'SessionStart', SESSION);
  await runWorker(p, {}, { ...workerEnv(p), HOME: home });
  expect(report({ env: { HOME: home } })).toMatchObject({ queue: { backlog: 1 }, capture: { stale: false }, errorLog: { lines: 0 } });
});

it('reports a capture as stale when a Stop waits next to a start with no file', () => {
  mkdirSync(archiveFile(NAMES.queueDir), { mode: 0o700 });
  testSourceRoot();
  queue(p, 'SessionStart', SESSION);
  queue(p, 'Stop', SESSION);
  expect(report()).toMatchObject({ queue: { backlog: 2 }, capture: { stale: true } });
});

it('reports a capture as stale when a session start has had no file for more than a day', () => {
  mkdirSync(archiveFile(NAMES.queueDir), { mode: 0o700 });
  testSourceRoot();
  queue(p, 'SessionStart', SESSION, { queuedAt: Date.now() - 25 * 60 * 60 * 1_000 });
  expect(report()).toMatchObject({ queue: { backlog: 1 }, capture: { stale: true } });
});

it('reports a capture as stale when the file of a new session start belongs to another folder', () => {
  mkdirSync(archiveFile(NAMES.queueDir), { mode: 0o700 });
  writeSession(p.root, SESSION, turn(homedir(), 1));
  queue(p, 'SessionStart', SESSION);
  expect(report()).toMatchObject({ queue: { backlog: 1 }, capture: { stale: true } });
});

it('reports the bytes of a known source that the archive has not captured yet', async () => {
  const path = writeSession(p.root, SESSION, turn(p.root, 1));
  queue(p, 'Stop', SESSION);
  await runWorkerOk(p);
  expect(report().capture.uncapturedBytes).toEqual({ kind: 'exact', bytes: 0 });
  const extra = jsonl([userEntry(9, 'a later question', {}, p.root)]);
  appendSourceFile(path, extra);
  expect(report().capture.uncapturedBytes).toEqual({ kind: 'exact', bytes: Buffer.byteLength(extra) });
  expect(report().capture.lastAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
});

/** Capture two sessions. The scan reads them in id order, so `OTHER_SESSION` comes first. */
async function captureTwoSessions(): Promise<{ readonly first: string; readonly second: string }> {
  const second = writeSession(p.root, SESSION, turn(p.root, 1));
  const first = writeSession(p.root, OTHER_SESSION, turn(p.root, 2));
  queue(p, 'Stop', SESSION);
  queue(p, 'Stop', OTHER_SESSION);
  await runWorkerOk(p);
  return { first, second };
}

it('says at least when the scan reads only the first sessions, and gives the exact total with room for all', async () => {
  const { first, second } = await captureTwoSessions();
  const extra = jsonl([userEntry(9, 'a later question', {}, p.root)]);
  appendSourceFile(first, extra);
  appendSourceFile(second, extra);
  const bytes = Buffer.byteLength(extra);
  expect(report().capture.uncapturedBytes).toEqual({ kind: 'exact', bytes: 2 * bytes });
  // The scan reads one session, so the total is a lower bound and not the whole.
  expect(report({ limits: { sessions: 1 } }).capture.uncapturedBytes).toEqual({ kind: 'at-least', bytes });
});

it('says at least when the stored offsets of a known session cannot be read', async () => {
  await captureTwoSessions();
  const [session] = unwrap(knownSessions(p));
  if (session === undefined) throw new Error('no known session');
  writeFileSync(join(p.root, session.paths.source), '{', { mode: 0o600 });
  expect(report().capture.uncapturedBytes).toMatchObject({ kind: 'at-least' });
});

it('says unknown when the source folder of Claude Code cannot be resolved', () => {
  expect(report({ env: {} }).capture.uncapturedBytes).toEqual({ kind: 'unknown' });
});

it('says at least when the size walk stops at its entry limit, and the exact total when it does not', () => {
  mkdirSync(join(p.root, NAMES.dataDir, 'extra'), { mode: 0o700 });
  for (const name of ['a', 'b', 'c']) writeFileSync(join(p.root, NAMES.dataDir, 'extra', name), name, { mode: 0o600 });
  const whole = report().sizes.archiveBytes;
  expect(whole.kind).toBe('exact');
  const cut = report({ limits: { entries: 3 } }).sizes.archiveBytes;
  expect(cut.kind).toBe('at-least');
  expect(cut.kind === 'at-least' && whole.kind === 'exact' && cut.bytes < whole.bytes).toBe(true);
});

it('says at least when a folder of the size walk cannot be listed', () => {
  const blocked = join(p.root, NAMES.dataDir, 'blocked');
  mkdirSync(blocked, { mode: 0o700 });
  writeFileSync(join(blocked, 'file'), 'content', { mode: 0o600 });
  chmodSync(blocked, 0o000);
  try {
    expect(report().sizes.archiveBytes).toMatchObject({ kind: 'at-least' });
  } finally {
    chmodSync(blocked, 0o700);
  }
});

it('says unknown for the index size when the archive folder cannot be listed', () => {
  const folder = join(p.root, archivePath(''));
  chmodSync(folder, 0o755);
  expect(report()).toMatchObject({ untrusted: [NAMES.archiveDir], sizes: { indexBytes: { kind: 'unknown' } } });
  chmodSync(folder, 0o700);
});

it('reports the cleanup period and leaves native memory settings out of the report', () => {
  const user = join(homedir(), 'claude-config');
  mkdirSync(user, { recursive: true });
  folders.push(user);
  expect(report().settings).toMatchObject({
    cleanupPeriodDays: { value: 30, known: false, low: false },
  });
  writeFileSync(join(user, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 3, autoMemoryEnabled: false }));
  const env = { HOME: homedir(), [NAMES.claudeConfigDirEnv]: user };
  expect(report({ env }).settings).toMatchObject({
    cleanupPeriodDays: { value: 3, known: true, low: true },
  });
  expect(report({ env }).settings).not.toHaveProperty('keysNotOff');
  unwrap(mergeSettings(p, { keys: { autoMemoryEnabled: false, autoDreamEnabled: false, cleanupPeriodDays: 30 } }));
  expect(report({ env }).settings).toMatchObject({ cleanupPeriodDays: { value: 30, known: true, low: false } });
});

it('reports the settings env keys and the environment that break the recursion guard', () => {
  unwrap(mergeSettings(p, { keys: { disableAllHooks: true, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0', [NAMES.internalEnv]: '1' } } }));
  const result = report({ env: { HOME: homedir(), [NAMES.internalEnv]: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' } });
  expect(result.settings.disableAllHooks).toBe(true);
  expect(result.settings.envProblems).toEqual([
    `${NAMES.internalEnv} in settings`,
    `${NAMES.internalEnv} in environment`,
  ]);
});

it('reports missing hook entries, a near match as foreign, and an unresolvable hook command', () => {
  const own = options();
  const parts = { node: NODE, entry: own.entry as string };
  expect(unwrap(doctor(p, own)).hooks).toEqual({ missing: [...HOOK_EVENTS], foreign: [], unresolvable: false });
  const real = { node: NODE, entry: realpathSync(parts.entry) };
  unwrap(mergeSettings(p, { hooks: HOOK_EVENTS.map(event => ({ event, command: hookCommand(real, event), timeout: 5 })) }));
  expect(unwrap(doctor(p, own)).hooks).toEqual({ missing: [], foreign: [], unresolvable: false });
  unwrap(mergeSettings(p, { hooks: [{ event: 'Stop', command: `${hookCommand(real, 'Stop')} --other`, timeout: 5 }] }));
  expect(unwrap(doctor(p, own)).hooks).toMatchObject({ missing: [], foreign: ['Stop'] });
  expect(unwrap(doctor(p, options({ entry: undefined }))).hooks).toMatchObject({ unresolvable: true });
});

it('reports the first hook setup fault and ignores memory settings', () => {
  const script = realpathSync(entry());
  const node = join(script, '..', 'node');
  const current = options({ node: process.execPath, entry: script });
  writeFileSync(node, '', { mode: 0o700 });
  expect(doctor(p, current)).toMatchObject({ ok: true, value: { setup: 'HOOK_MISSING' } });
  unwrap(installHooks(p, hookSpecs({ node, entry: script })));
  unwrap(mergeSettings(p, { keys: { autoMemoryEnabled: true, autoDreamEnabled: true } }));
  expect(doctor(p, current)).toMatchObject({ ok: true, value: { setup: 'ok' } });

  rmSync(node);
  expect(doctor(p, current)).toMatchObject({ ok: true, value: { setup: 'HOOK_NODE_INVALID' } });
  writeFileSync(node, '', { mode: 0o700 });
  rmSync(script);
  expect(doctor(p, current)).toMatchObject({ ok: true, value: { setup: 'HOOK_ENTRY_INVALID' } });
});

it.each(['', '/fixture-consent.json'])('reports an unsigned store as not active in managed mode (%j)', consent => {
  const parts = { node: process.execPath, entry: realpathSync(entry()) };
  unwrap(installHooks(p, hookSpecs(parts)));
  expect(report(parts).setup).toBe('ok');
  expect(report({ ...parts, env: { HOME: homedir(), [NAMES.consentFileEnv]: consent } }).setup).toBe('NOT_ACTIVE');
});

it('requires the current entry in managed mode but accepts the node of init', () => {
  const script = realpathSync(entry());
  const node = join(script, '..', 'node');
  writeFileSync(node, '', { mode: 0o700 });
  const current = options({ node: process.execPath, entry: script, env: { HOME: homedir(), [NAMES.consentFileEnv]: '' } });
  unwrap(withLock(p, 0, 2_000, () => writeProjectMode(p, true)));
  p = unwrap(checkActiveProject(p.root));
  unwrap(installHooks(p, hookSpecs({ node, entry: realpathSync(entry()) })));
  expect(unwrap(doctor(p, current)).setup).toBe('HOOK_MISSING');
  unwrap(installHooks(p, hookSpecs({ node, entry: script })));
  expect(unwrap(doctor(p, current)).setup).toBe('ok');
});

it('combines setup checks and reports the last curator code and daily totals', () => {
  const root = initializedRoot(true);
  folders.push(root);
  const fake = installFakeClaude();
  const bin = fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url));
  const cli = (command: string) => spawnWithStdin(process.execPath, [bin, command], { cwd: root, env: fake.env, input: '' });
  try {
    expect(cli('init')).toMatchObject({ kind: 'clean' });
    const active = unwrap(checkActiveProject(root));
    const folder = join(active.storeDir, NAMES.curationDir);
    const log = join(folder, 'calls.log');
    writeFileSync(`${log}.1`, '{"at":"2026-12-21T23:59:59.000Z","inputTokens":3,"outputTokens":2,"code":"ok"}\n', { mode: 0o600 });
    writeFileSync(log, [
      '{"at":"2026-12-21T23:59:59.000Z","inputTokens":7,"outputTokens":4,"code":"ok"}',
      '{"at":"2026-12-22T00:00:00.000Z","inputTokens":null,"outputTokens":0,"code":"CURATION_TIMEOUT"}',
      '{"at":"2026-12-22T00:00:01.000Z","inputTokens":999,"outputTokens":999,"code":"ok","text":"extra"}',
      '{"at":',
    ].join('\n'), { mode: 0o600 });
    rmSync(join(fake.dir, 'claude'));

    const found = cli('doctor');
    expect(found).toMatchObject({ kind: 'clean' });
    if (found.kind !== 'clean') return;
    const reports = Array.from(found.stdout.matchAll(/^(?:archive|curation): (\{[\s\S]*?^\})/gmu), ([, text]) => JSON.parse(text ?? '') as unknown);
    expect(reports).toMatchObject([
      { setup: 'NOT_FOUND' },
      { curator: 'CURATION_TIMEOUT', days: [
        { day: '2026-12-21', calls: 2, inputTokens: 10, outputTokens: 6, unknownInput: 0, unknownOutput: 0 },
        { day: '2026-12-22', calls: 1, inputTokens: 0, outputTokens: 0, unknownInput: 1, unknownOutput: 0 },
      ] },
    ]);
    rmSync(join(folder, `${NAMES.curationDir}${NAMES.databaseSuffix}`));
    expect(cli('doctor')).toMatchObject({ kind: 'clean', stdout: expect.stringContaining('"setup": "CURATION_STORE_MISSING"') });
  } finally {
    fake.dispose();
  }
}, 60_000);

it('names the install lock file of a non-git project when it exists', () => {
  expect(report().installLockFile).toBeNull();
  writeFileSync(join(p.root, NAMES.nonGitInstallLock), '', { mode: 0o600 });
  expect(report().installLockFile).toBe(NAMES.nonGitInstallLock);
});

it('holds no absolute path and no session text in its report', async () => {
  writeSession(p.root, SESSION, turn(p.root, 1));
  queue(p, 'Stop', SESSION);
  await runWorkerOk(p);
  const text = JSON.stringify(report());
  expect(text).not.toContain(p.root);
  expect(text).not.toContain('question 1');
});

it('is the lazy slot of the package: it answers the same report and refuses a project that is not checked', async () => {
  expect(await launched.doctor({ ...p })).toEqual(err('NOT_ACTIVE'));
  const result = await launched.doctor(p);
  expect(result.ok).toBe(true);
});

describe('the recall registration', () => {
  const fakes: FakeClaude[] = [];
  afterEach(() => { for (const fake of fakes.splice(0)) fake.dispose(); });
  const withFake = (): { fake: FakeClaude; own: DoctorOptions } => {
    const fake = installFakeClaude();
    fakes.push(fake);
    return { fake, own: options({ env: fake.env }) };
  };
  const source = (own: DoctorOptions) => ({ node: NODE, entry: own.entry });

  it('reports CLI only recall when no claude is found', () => {
    expect(report().recall).toEqual({ mcp: 'unavailable', cliOnly: true });
  });

  it('reports an absent entry as CLI only and an entry that is ours as registered', () => {
    const { fake, own } = withFake();
    expect(unwrap(doctor(p, own)).recall).toEqual({ mcp: 'absent', cliOnly: true });
    expect(registerMcp(p.root, source(own), { env: fake.env })).toBe('registered');
    expect(unwrap(doctor(p, own)).recall).toEqual({ mcp: 'registered', cliOnly: false });
  });

  it('reports an entry with our name and another command as foreign and CLI only, and changes nothing', () => {
    const { fake, own } = withFake();
    fake.seed(p.root, NAMES.mcpServer, { command: '/usr/bin/true', args: [] });
    expect(unwrap(doctor(p, own)).recall).toEqual({ mcp: 'foreign', cliOnly: true });
    expect(fake.calls().map(call => call.argv[1])).toEqual(['get']);
    expect(fake.entries(p.root)[NAMES.mcpServer]).toMatchObject({ command: '/usr/bin/true' });
  });
});

describe('the hook events with no session path', () => {
  const TIME = '2026-12-30T10:00:00.000Z';
  const path = (): string => join(p.root, archivePath(NAMES.hookMisses));
  const seed = (count: number): void => writeFileSync(path(), `{"v":1,"count":${count},"last":"${TIME}"}\n`, { mode: 0o600 });
  const UNREAD = 'Hooks: the count of the events with no session path can not be read.';

  it('gives no note with no count', () => {
    expect(report().hookNote).toBeUndefined();
  });

  it.each([
    [1, `At least 1 hook event had no session path and was not stored, the last one at ${TIME}. Claude Code or another program sent it.`],
    [2, `At least 2 hook events had no session path and were not stored, the last one at ${TIME}. Claude Code or another program sent them.`],
  ])('names %i in one line, and writes nothing', (count, line) => {
    seed(count);
    const before = snapshot(join(p.root, NAMES.dataDir));

    expect(report().hookNote).toBe(line);
    expect(snapshot(join(p.root, NAMES.dataDir))).toEqual(before);
  });

  it('says that a damaged count can not be read', () => {
    writeFileSync(path(), 'not JSON', { mode: 0o600 });

    expect(report().hookNote).toBe(UNREAD);
  });

  it('says that a count behind a link can not be read, and names the link', () => {
    const target = join(p.root, 'elsewhere.json');
    writeFileSync(target, `{"v":1,"count":7,"last":"${TIME}"}\n`, { mode: 0o600 });
    symlinkSync(target, path());

    expect(report().hookNote).toBe(UNREAD);
    expect(report().untrusted).toEqual([`${NAMES.archiveDir}/${NAMES.hookMisses}`]);
  });
});

describe('the file skipped-starts.json of a store of 0.3.0', () => {
  const path = (): string => join(p.root, archivePath(NAMES.skippedStarts));

  it.each([
    ['a count', '{"v":1,"count":7,"last":"2026-12-30T10:00:00.000Z"}\n'],
    ['damaged bytes', '{"v":1,'],
  ])('with %s changes nothing in the report, and stays', (_name, bytes) => {
    const without = report();
    writeFileSync(path(), bytes, { mode: 0o600 });

    const found = report();

    expect({ ...found, sizes: without.sizes }).toEqual(without);
    expect(readFileSync(path(), 'utf8')).toBe(bytes);
  });

  it('is named with the untrusted ones when it is a link', () => {
    const target = join(p.root, 'elsewhere.json');
    writeFileSync(target, '{}\n', { mode: 0o600 });
    symlinkSync(target, path());

    expect(report().untrusted).toEqual([`${NAMES.archiveDir}/${NAMES.skippedStarts}`]);
  });
});

describe('the sessions of other agents whose folder is gone', () => {
  const cachePath = (): string => join(p.root, archivePath(NAMES.agentsCache));
  const gone = { kind: 'gone', day: '2026-12-29', folders: 1 } as const;
  const seeded = (count: number): void => {
    const sessions = new Map<string, CacheEntry>([['f'.repeat(32), { kind: 'other' }]]);
    for (let at = 0; at < count; at += 1) sessions.set(String(at).repeat(32), gone);
    unwrap(writeCache(p, { sessions, folders: ['/invented/work'], stamp: null, listed: new Set() }));
  };

  it.each([
    [1, 'Other agents: 1 session is not stored, because its folder is gone and its project is not known.'],
    [3, 'Other agents: 3 sessions are not stored, because their folder is gone and its project is not known.'],
  ])('names %i of them in one line, and writes nothing', (count, line) => {
    seeded(count);
    const before = snapshot(join(p.root, NAMES.dataDir));

    expect(report().otherAgentsNotes).toEqual([line]);
    expect(snapshot(join(p.root, NAMES.dataDir))).toEqual(before);
  });

  it('gives no line with none of them', () => {
    expect(report().otherAgentsNotes).toBeUndefined();
    seeded(0);
    expect(report().otherAgentsNotes).toBeUndefined();
  });

  it('gives no line, and does not fail, with a cache that can not be read', () => {
    seeded(2);
    chmodSync(cachePath(), 0o644);

    expect(report().otherAgentsNotes).toBeUndefined();
  });

  it('gives no line in a managed project', () => {
    seeded(2);
    unwrap(withLock(p, 0, 2_000, () => writeProjectMode(p, true)));
    p = unwrap(checkActiveProject(p.root));

    expect(report().otherAgentsNotes).toBeUndefined();
  });

  it('adds one line for each finding about an entry in an active agent, after that line', () => {
    seeded(1);
    const home = realpathSync(mkdtempSync(join(homedir(), 'agent-home-')));
    folders.push(home);
    mkdirSync(join(home, '.kimi-code'), { mode: 0o755 });
    writeFileSync(join(home, '.kimi-code', 'mcp.json'), '{"mcpServers":{"archive":{"command":"other"}}}');
    writeFileSync(join(home, '.kimi-code', 'mcp.json.archive-backup'), '{}', { mode: 0o600 });
    const table = fixedTable('kimi-code');

    expect(report({ env: { HOME: home }, table }).otherAgentsNotes).toEqual([
      'Other agents: 1 session is not stored, because its folder is gone and its project is not known.',
      'Kimi Code has an MCP entry named archive that is not ours. It stays as it is.',
      `A backup that no entry names stays, and it can stop a new entry. If you do not need it, move it away: ${
        join(home, '.kimi-code', 'mcp.json.archive-backup')}`,
    ]);
    expect(report({ env: { HOME: home }, table: CLAUDE_ONLY }).otherAgentsNotes).toHaveLength(1);
  });
});

describe('the agents that are off in the project', () => {
  const decisionFile = (): string => join(p.root, archivePath('agents.json'));
  const decide = (...off: string[]): void =>
    writeFileSync(decisionFile(), JSON.stringify({ v: 1, agents: {}, off }), { mode: 0o600 });
  const offLine = (product: string): string =>
    `${product} is off in this project: the archive stores no sessions of it, makes no entry in it, and gives it nothing, also no search.`;

  it('gives one line for each agent of the table that is off, also for an inactive one', () => {
    decide('pi', 'codex');

    expect(report().otherAgentsNotes).toEqual([offLine('Codex'), offLine('Pi')]);
  });

  it('says that the off list does not stop Claude Code, and gives no line for a key that the table does not know', () => {
    decide('claude-code', 'no-such-agent');

    expect(report().otherAgentsNotes).toEqual([
      'The entry claude-code in the off list of agents.json does not stop Claude Code. To stop it, run: archive uninstall',
    ]);
  });

  it('gives no line with no agent off and with no file, and the line of a damaged file', () => {
    expect(report().otherAgentsNotes).toBeUndefined();
    decide();
    expect(report().otherAgentsNotes).toBeUndefined();
    writeFileSync(decisionFile(), '{"off":["codex"]', { mode: 0o600 });
    expect(report().otherAgentsNotes).toEqual([
      'agents.json can not be read, so the archive stores no session of another agent.',
    ]);
  });

  it('gives no line in a managed project', () => {
    decide('codex');
    unwrap(withLock(p, 0, 2_000, () => writeProjectMode(p, true)));
    p = unwrap(checkActiveProject(p.root));

    expect(report().otherAgentsNotes).toBeUndefined();
  });
});

describe('a session that waits because its write does not end in the hold time', () => {
  const short = (id: SessionId): string => id.slice(0, 8);
  const one = (id: SessionId): string => '1 session waits, because the store or a file of its agent was busy, or its write needs more than 2 seconds: ' +
    `${short(id)}. The next capture tries it again.`;
  const note = (): string | undefined => report().waitingNote;
  const busy = (id: SessionId, lines: number): void => {
    for (let line = 0; line < lines; line += 1) unwrap(logError(p, { code: 'LOCK_BUSY', sessionId: id }));
  };
  const cached = (id: SessionId, state: 'next-wake' | 'done'): void => {
    const entry: CacheEntry = { kind: 'ours', id, start: '', from: [], state, sig: '', cover: '', pass: '' };
    unwrap(writeCache(p, { sessions: new Map([['f'.repeat(32), entry]]), folders: [], stamp: null, listed: new Set() }));
  };

  /** A clock on which the plan of the write of one session takes longer than the hold time. */
  function slowPlan(session: SessionId): WorkerOptions {
    let now = 0;
    return {
      clock: () => now,
      onStep: (step, id) => { if (step === 'tombstones' && id === session) now += CAPTURE_HOLD_MS + 1; },
    };
  }

  it.each([['a single write', [SESSION]], ['a group write', [SESSION, OTHER_SESSION]]])(
    'names it after three passes of %s, and gives no line after it is stored', async (_name, ids) => {
      testSourceRoot();
      for (const id of ids) {
        writeSession(p.root, id, turn(p.root, 1));
        queue(p, 'Stop', id);
      }

      for (let pass = 0; pass < 3; pass += 1) await runWorker(p, slowPlan(SESSION));
      expect(note()).toBe(one(SESSION));

      await runWorkerOk(p);
      expect(note()).toBeUndefined();
    },
  );

  it('gives no line with two lines of a busy write', () => {
    queue(p, 'Stop', SESSION);
    busy(SESSION, 2);

    expect(note()).toBeUndefined();

    busy(SESSION, 1);
    expect(note()).toBe(one(SESSION));
  });

  it('gives no line for a session that does not wait', () => {
    busy(SESSION, 3);
    queue(p, 'Stop', OTHER_SESSION);

    expect(note()).toBeUndefined();
  });

  it('names a session of another agent only while it waits for the next wake', () => {
    busy(SESSION, 3);

    cached(SESSION, 'next-wake');
    expect(note()).toBe(one(SESSION));

    cached(SESSION, 'done');
    expect(note()).toBeUndefined();
  });

  it('names at most ten, and counts the others', () => {
    const ids = Array.from({ length: 12 }, (_, at) => `${String(at + 10)}000000-0000-4000-8000-000000000000` as SessionId);
    for (const id of ids) {
      queue(p, 'Stop', id);
      busy(id, 3);
    }

    expect(note()).toBe('12 sessions wait, because the store or a file of their agent was busy, or their writes need more than 2 seconds: ' +
      `${ids.slice(0, 10).map(short).join(', ')}, and 2 more. The next capture tries them again.`);
  });

  it.each([
    ['a damaged log', () => writeFileSync(archiveFile(NAMES.errorLog), 'invented\n', { flag: 'a' })],
    ['a queue folder that fails its check', () => chmodSync(archiveFile(NAMES.queueDir), 0o755)],
  ])('gives no line, and does not fail, with %s', (_name, damage) => {
    queue(p, 'Stop', SESSION);
    busy(SESSION, 3);

    damage();

    expect(note()).toBeUndefined();
  });

  it('gives no line, and does not fail, with a cache that fails its check', () => {
    busy(SESSION, 3);
    cached(SESSION, 'next-wake');

    chmodSync(archiveFile(NAMES.agentsCache), 0o644);

    expect(note()).toBeUndefined();
  });
});

describe('sessions that share a number of the store', () => {
  const TWIN = 'f7347f14-76b7-40cb-91da-193301d6afea' as SessionId;
  const note = (): string | undefined => report().sharedNumberNote;
  /** Three stored sessions. Then the first two get one number by hand, as an earlier version could leave them. */
  function share(): void {
    for (const id of [SESSION, OTHER_SESSION, TWIN]) unwrap(writeBatch(p, fixtureBatch(id, 0, 1)));
    unwrap(writeHeader(p, { ...unwrap(findHeader(p, OTHER_SESSION)), capture_seq: 1 }));
  }

  it('gives no line for a store where each session has its own', () => {
    for (const id of [SESSION, OTHER_SESSION]) unwrap(writeBatch(p, fixtureBatch(id, 0, 1)));

    expect(note()).toBeUndefined();
  });

  it('names them in one line, and writes nothing', () => {
    share();
    const before = snapshot(join(p.root, NAMES.dataDir));

    expect(note()).toBe('These sessions share a number in the store: 0b7c2f1e, f7347f14. ' +
      'No text is lost. The next stored prompt repairs it.');
    expect(snapshot(join(p.root, NAMES.dataDir))).toEqual(before);
  });

  it('gives no line for a pair where one session is deleted', () => {
    share();
    unwrap(appendTombstone(p, { sessionId: SESSION, reason: 'forget', deletedAt: '2026-12-14T00:00:00Z' }));

    expect(note()).toBeUndefined();
  });

  it('gives no line, and does not fail, with a header that can not be read', () => {
    share();
    writeFileSync(join(p.root, unwrap(pathsForHeader(unwrap(findHeader(p, TWIN)))).header), 'invented', { mode: 0o600 });

    expect(note()).toBeUndefined();
  });
});

describe('sessions that were stored with older rules for secrets', () => {
  const THIRD = 'f7347f14-76b7-40cb-91da-193301d6afea' as SessionId;
  const ONE = '1 session was';
  const TAIL = 'stored with older rules for secrets. To apply the present rules, run: archive redact --rerun';
  const note = (): string | undefined => report().olderRulesNote;
  const store = (id: SessionId, redactionVersion: number): void => {
    unwrap(writeBatch(p, fixtureBatch(id, 0, 1, { redactionVersion })));
  };
  const old = (id: SessionId): void => store(id, RULESET_VERSION - 1);
  const present = (id: SessionId): void => store(id, RULESET_VERSION);
  const remove = (id: SessionId): void => {
    unwrap(appendTombstone(p, { sessionId: id, reason: 'forget', deletedAt: '2026-12-14T00:00:00Z' }));
  };
  /** A session of Codex with the present rules, whose stored calls the tool table `tools` judged. */
  function agentSessionOf(tools: string): void {
    const id = unwrap(sessionIdFor('reader', unwrap(parseAgentKey('codex')), 'rollout-0001'));
    const batch = sideBatch(id);
    unwrap(writeBatch(p, {
      ...batch, redaction: { rules: 'fixture', version: RULESET_VERSION },
      side: { ...(batch.side as NonNullable<typeof batch.side>), tools },
    }));
  }

  it('gives no line where each session has the present rules', () => {
    present(SESSION);
    agentSessionOf(toolTableOf('codex').version);

    expect(note()).toBeUndefined();
  });

  it('gives the line for one session, and writes nothing', () => {
    old(SESSION);
    present(OTHER_SESSION);
    const before = snapshot(join(p.root, NAMES.dataDir));

    expect(note()).toBe(`${ONE} ${TAIL}`);
    expect(snapshot(join(p.root, NAMES.dataDir))).toEqual(before);
  });

  it('counts several sessions', () => {
    for (const id of [SESSION, OTHER_SESSION, THIRD]) old(id);

    expect(note()).toBe(`3 sessions were ${TAIL}`);
  });

  it('counts no deleted session', () => {
    old(SESSION);
    old(OTHER_SESSION);
    remove(SESSION);
    expect(note()).toBe(`${ONE} ${TAIL}`);

    remove(OTHER_SESSION);
    expect(note()).toBeUndefined();
  });

  it('counts a session of another agent whose tool table is not the present one', () => {
    agentSessionOf('0');

    expect(note()).toBe(`${ONE} ${TAIL}`);
  });

  it('gives no line after a run', async () => {
    old(SESSION);
    agentSessionOf('0');
    const engine = { redact: (text: string, cap: number) => Promise.resolve(redactText(text, cap)), close: () => undefined, spent: () => false };

    unwrap(await rerunRedaction(p, { makeRunner: () => engine }));

    expect(note()).toBeUndefined();
  });

  it('gives no line, and does not fail, with a header that can not be read', () => {
    old(SESSION);
    old(OTHER_SESSION);
    writeFileSync(join(p.root, unwrap(pathsForHeader(unwrap(findHeader(p, OTHER_SESSION)))).header), 'invented', { mode: 0o600 });

    expect(note()).toBeUndefined();
  });
});
