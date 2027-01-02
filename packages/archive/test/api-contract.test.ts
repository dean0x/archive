import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as archive from '@internal/archive';
import { NAMES, err, ok } from '@internal/contract';
import type { ArchiveEvent, ErrorCode, HookPayload, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, OTHER_ID, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  appendFixtureEvent, appendFixtureTombstone, fixtureState, sessionFixture, writeFixtureHeader, writeFixtureState,
} from '../../../tests/helpers/record-fixture.js';
import { STATE_PATH, TOMBSTONES_PATH } from '../src/store/paths.js';
import { scanSecrets as scanSpans } from '../src/redact/scan.js';
import { RULE_SAMPLES } from './fixtures/rule-samples.js';

const PUBLIC_API = [
  'addSession', 'agentSessionCounts', 'appendFeedback', 'checkActiveProject', 'checkClaudeDir', 'checkSessionPath', 'copyGroups', 'countHookMiss', 'currentCursor', 'doctor',
  'forgetSessions', 'guardPath', 'handlers',
  'hasConsentMark', 'hookEntries', 'install', 'isManagedOnDisk', 'isManagedProject', 'letInSession', 'listDeletions', 'listRecentSessions', 'listSessions', 'loadLifecycle', 'loadSecretScan', 'logHookError',
  'matchSessions', 'openAgentStart', 'ownedHooks', 'planForget','preflightInit', 'projectFolders', 'readAnchorSibling', 'readConsent', 'readEvents', 'recheckProject', 'recordHooks', 'reindexArchive', 'removeAnchorSibling',
  'rerunRedaction', 'resolveCitation',
  'resolveHookProject', 'resolveInstallCommand', 'resolveProject', 'runAgentMcpServer', 'runCaptureWorker', 'runMcpServer', 'searchRecall', 'sessionOrigins', 'settingsFile', 'showRecall',
  'standaloneWorkerProject', 'storePath', 'system', 'uninstall', 'whileBusy', 'writeAnchorSibling', 'writeConsentMark',
];

const AT = '2026-12-14T00:00:00Z';
const sid = (n: number) => `f7347f14-76b7-40cb-91da-${String(n).padStart(12, '0')}`;
let p: ProjectRef;
beforeEach(() => { p = unwrap(archive.checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

it('exports only the contract API', () => {
  expect(Object.keys(archive).sort()).toEqual(PUBLIC_API);
  expect(archive.resolveProject(p.root)).toEqual(ok(p));
  expect(archive.guardPath(p, STATE_PATH, 'read')).toEqual(ok(undefined));
  expect(archive.storePath(p, STATE_PATH)).toBe(join(p.storeDir, NAMES.archiveDir, NAMES.state));
  expect(archive.readAnchorSibling(p, 'archive-fixture')).toEqual(err('NO_ANCHOR'));
});

it('loads the synchronous secret scan through the door and wraps its spans (7.4)', async () => {
  const loaded = await archive.loadSecretScan();
  if (!loaded.ok) return expect.unreachable();
  const scan = loaded.value;
  let found = 0;
  for (const sample of Object.values(RULE_SAMPLES)) {
    const spans = scanSpans(sample.text);
    if (!spans.ok) return expect.unreachable();
    const hits = scan(sample.text);
    expect(hits).toEqual(ok({ hits: [...spans.value] }));
    if (hits.ok && hits.value.hits.length > 0) found += 1;
  }
  expect(found).toBeGreaterThan(0);
  expect(scan('ordinary text')).toEqual(ok({ hits: [] }));
  expect(scan('x'.repeat(65_537))).toEqual(err('INPUT_TOO_LARGE'));
  const { proxy, revoke } = Proxy.revocable(new Uint8Array(0), {});
  revoke();
  expect(Reflect.apply(scan, undefined, [proxy])).toEqual(err('BAD_INPUT'));
  expect(await archive.loadSecretScan()).toEqual(loaded);
});

it('returns fixed errors for hostile input at every callable public entry point', async () => {
  const { proxy, revoke } = Proxy.revocable(new Uint8Array(0), {});
  revoke();
  const cases = {
    addSession: [[p, proxy], 'BAD_INPUT'],
    agentSessionCounts: [[proxy], 'NOT_ACTIVE'],
    letInSession: [[p, proxy], 'BAD_INPUT'],
    appendFeedback: [[p, proxy], 'BAD_INPUT'],
    checkActiveProject: [[proxy], 'BAD_INPUT'],
    checkClaudeDir: [[proxy], 'BAD_INPUT'],
    checkSessionPath: [[proxy], 'BAD_INPUT'],
    copyGroups: [[p, proxy], 'BAD_INPUT'],
    countHookMiss: [[proxy], 'NOT_ACTIVE'],
    currentCursor: [[proxy], 'NOT_ACTIVE'],
    doctor: [[proxy], 'NOT_ACTIVE'],
    forgetSessions: [[p, proxy], 'BAD_INPUT'],
    guardPath: [[p, proxy, 'read'], 'BAD_INPUT'],
    hookEntries: [[proxy], 'BAD_INPUT'],
    install: [[proxy], 'NOT_ACTIVE'],
    isManagedOnDisk: [[proxy], 'NOT_ACTIVE'],
    listDeletions: [[p, proxy], 'BAD_INPUT'],
    listRecentSessions: [[p, proxy], 'BAD_INPUT'],
    listSessions: [[p, proxy], 'BAD_INPUT'],
    logHookError: [[p, proxy, NAMES.archiveDir], 'BAD_INPUT'],
    matchSessions: [[p, proxy, 1_000], 'BAD_INPUT'],
    ownedHooks: [[proxy, proxy], 'NOT_ACTIVE'],
    openAgentStart: [[p, proxy], 'BAD_INPUT'],
    planForget: [[p, proxy], 'BAD_INPUT'],
    preflightInit: [[proxy], 'BAD_INPUT'],
    projectFolders: [[proxy], 'BAD_INPUT'],
    readAnchorSibling: [[p, proxy], 'BAD_INPUT'],
    readEvents: [[p, sid(1), proxy], 'BAD_INPUT'],
    recheckProject: [[proxy], 'NOT_ACTIVE'],
    recordHooks: [[proxy, proxy], 'NOT_ACTIVE'],
    reindexArchive: [[proxy], 'NOT_ACTIVE'],
    removeAnchorSibling: [[p, proxy], 'BAD_INPUT'],
    rerunRedaction: [[p, proxy], 'BAD_INPUT'],
    resolveCitation: [[p, proxy], 'BAD_INPUT'],
    resolveHookProject: [[undefined, proxy], 'BAD_INPUT'],
    resolveInstallCommand: [[p.root, proxy], 'BAD_INPUT'],
    resolveProject: [[proxy], 'BAD_INPUT'],
    runCaptureWorker: [[proxy], 'BAD_INPUT'],
    runAgentMcpServer: [[p, proxy], 'BAD_INPUT'],
    runMcpServer: [[p, proxy], 'BAD_INPUT'],
    searchRecall: [[p, proxy], 'BAD_INPUT'],
    sessionOrigins: [[p, proxy], 'BAD_INPUT'],
    showRecall: [[p, proxy], 'BAD_INPUT'],
    standaloneWorkerProject: [[proxy], 'NOT_ACTIVE'],
    uninstall: [[proxy], 'NOT_ACTIVE'],
    writeAnchorSibling: [[p, 'archive-fixture', proxy], 'BAD_INPUT'],
  } satisfies Record<Exclude<keyof typeof archive, 'handlers' | 'loadLifecycle' | 'loadSecretScan' | 'settingsFile' | 'storePath' | 'readConsent' | 'writeConsentMark' | 'hasConsentMark' | 'isManagedProject' | 'system' | 'whileBusy'>, [unknown[], ErrorCode]>;

  const { handlers, loadLifecycle, loadSecretScan, settingsFile, storePath, readConsent, writeConsentMark, hasConsentMark, isManagedProject, system: _system, whileBusy: _whileBusy, ...api } = archive;
  // The pure mapper receives only a checked project and a guarded logical name.
  expect(storePath(p, STATE_PATH)).toBe(join(p.storeDir, NAMES.archiveDir, NAMES.state));
  expect(Object.keys(cases).sort()).toEqual(Object.keys(api).sort());
  expect(Reflect.apply(isManagedProject, undefined, [proxy])).toBe(false);
  expect(Reflect.apply(hasConsentMark, undefined, [proxy, sid(1), 'a'.repeat(32)])).toBe(false);
  expect(Reflect.apply(readConsent, undefined, [p, proxy])?.id).toBeNull();
  expect(Reflect.apply(writeConsentMark, undefined, [p, proxy, 'a'.repeat(32)])).toEqual(err('BAD_INPUT'));
  // The one hook handler is the capture handler. Its behavior is in handlers.test.ts.
  expect(handlers).toHaveLength(1);
  // The settings writer and the two loaders take no hostile value of their own: the writer takes a checked project,
  // and the loaders take no argument. Their behavior is in settings-file.test.ts, install.test.ts and the scan test
  // above, which also gives the loaded scan a hostile value.
  expect(Object.keys(settingsFile).sort()).toEqual(['merge', 'remove']);
  expect(await loadSecretScan()).toMatchObject({ ok: true });
  expect(await loadLifecycle()).toMatchObject({ ok: true });
  for (const name of Object.keys(cases) as (keyof typeof cases)[]) {
    const [args, code] = cases[name];
    const result: unknown = await Reflect.apply(api[name], undefined, args);
    expect(result, name).toEqual(err(code));
  }
});

it('checks the project identity again before it approves a consumer path', () => {
  writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), projectBytes(OTHER_ID));
  expect(archive.guardPath(p, STATE_PATH, 'read')).toEqual(err('NOT_ACTIVE'));
});

it('stops consumer writes but permits reads when the queue fails its checks', () => {
  const path = join(NAMES.dataDir, NAMES.curationDir, 'fixture');
  symlinkSync('missing', join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir));
  expect(archive.guardPath(p, path, 'write')).toEqual(err('UNTRUSTED_FILE'));
  expect(archive.guardPath(p, path, 'read')).toEqual(ok(undefined));
});

it('refuses an unreadable source payload without a path lookup', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  expect(archive.resolveHookProject(undefined, proxy as HookPayload)).toEqual(err('BAD_INPUT'));
});

it('uses the Git project root and round trips bounded anchor bytes', () => {
  const root = initializedRoot(true);
  try {
    const child = join(root, 'subdir');
    mkdirSync(child);
    const project = unwrap(archive.resolveProject(child));
    expect(project.root).toBe(root);
    const bytes = new Uint8Array([1, 2, 3]);
    Object.defineProperty(bytes, 'byteLength', { get: () => { throw new Error('Unexpected accessor'); } });
    const name = 'archive-fixture';
    expect(archive.writeAnchorSibling(project, name, bytes)).toEqual(ok(undefined));
    expect(Array.from(unwrap(archive.readAnchorSibling(project, name)))).toEqual([1, 2, 3]);
    expect(archive.removeAnchorSibling(project, name)).toEqual(ok(undefined));
  } finally {
    rmSync(root, { recursive: true });
  }
});

function event(seq: number, kind: ArchiveEvent['kind']): ArchiveEvent {
  return {
    seq, ts: AT, kind, agent: 'main', tool: null, tool_use_id: null, head: null,
    text: 'fixture', truncated: false, redactions: 0, source_uid: `${sid(1)}:${seq - 1}`,
  };
}

it('pages by capture cursor and preserves that cursor when the index generation changes', () => {
  const { currentCursor, listSessions } = archive;
  const one = sessionFixture(p, sid(3), 1);
  const two = sessionFixture(p, sid(2), 2);
  const three = sessionFixture(p, sid(1), 3);
  for (const header of [three, two, one]) unwrap(writeFixtureHeader(p, header));
  unwrap(writeFixtureState(p, fixtureState({ published: 3 })));
  let cursor = 0;
  for (const header of [one, two, three]) {
    const page = unwrap(listSessions(p, { afterCursor: cursor, limit: 1 }));
    expect(page).toEqual({ sessions: [header], cursor: header.capture_seq });
    cursor = page.cursor;
  }
  unwrap(writeFixtureState(p, fixtureState({ published: 3, index_gen: 2 })));
  expect(currentCursor(p)).toEqual(ok(3));
  expect(listSessions(p, { afterCursor: cursor, limit: 1 })).toEqual(ok({ sessions: [], cursor }));
});

it('uses the default page sizes and returns recent sessions newest first', () => {
  const { listSessions, listRecentSessions } = archive;
  for (let n = 1; n <= 101; n += 1) unwrap(writeFixtureHeader(p, sessionFixture(p, sid(n), n)));
  unwrap(writeFixtureState(p, fixtureState({ published: 102 })));
  expect(unwrap(listSessions(p, {}))).toMatchObject({ cursor: 100 });
  const snapshot = unwrap(listRecentSessions(p, {}));
  expect(snapshot.upperCursor).toBe(102);
  expect(snapshot.sessions.map(session => session.capture_seq)).toEqual([101, 100, 99, 98, 97, 96, 95, 94, 93, 92]);
  expect(unwrap(listRecentSessions(p, { limit: 50 })).sessions).toHaveLength(50);
  expect(listRecentSessions(p, { limit: 51 })).toEqual(err('LIMIT_TOO_LARGE'));
});

it('pages durable events by matching kind up to the header count before publication', () => {
  const { readEvents, resolveCitation } = archive;
  const header = sessionFixture(p, sid(1), 2, 3);
  unwrap(writeFixtureHeader(p, header));
  unwrap(writeFixtureState(p, fixtureState({ published: 1 })));
  const visible = event(3, 'user');
  for (const record of [event(1, 'user'), event(2, 'assistant'), visible, event(4, 'user')]) {
    unwrap(appendFixtureEvent(p, header, record));
  }
  expect(readEvents(p, sid(1), { afterSeq: 1, kinds: ['user'], limit: 1 })).toEqual(ok({ events: [visible], lastSeq: 3 }));
  expect(readEvents(p, sid(1), { afterSeq: 3 })).toEqual(ok({ events: [], lastSeq: 3 }));
  expect(resolveCitation(p, `${sid(1)}#3`)).toEqual(ok(visible));
  expect(resolveCitation(p, `${sid(1)}#4`)).toEqual(err('NOT_FOUND'));
});

it('pages complete tombstones and resolves a removed session as deleted', () => {
  const { currentCursor, listDeletions, listSessions, listRecentSessions, readEvents, resolveCitation } = archive;
  unwrap(writeFixtureState(p, fixtureState({ published: 2 })));
  unwrap(writeFixtureHeader(p, sessionFixture(p, sid(2), 2)));
  const retention = { session_id: sid(1), deleted_at: AT, reason: 'retention' };
  const forget = { session_id: sid(2), deleted_at: AT, reason: 'forget' };
  unwrap(appendFixtureTombstone(p, { n: 1, ...retention }));
  unwrap(appendFixtureTombstone(p, { n: 2, ...forget }));
  expect(listDeletions(p, { limit: 1 })).toEqual(ok({ deletions: [retention], cursor: 1 }));
  expect(listDeletions(p, { afterCursor: 1 })).toEqual(ok({ deletions: [forget], cursor: 2 }));
  expect(listDeletions(p, { afterCursor: 2 })).toEqual(ok({ deletions: [], cursor: 2 }));
  expect(listSessions(p, {})).toEqual(ok({ sessions: [], cursor: 0 }));
  expect(listRecentSessions(p, {})).toEqual(ok({ sessions: [], upperCursor: 2 }));
  expect(resolveCitation(p, `${sid(1)}#1`)).toEqual(ok({ deleted: true }));
  expect(readEvents(p, sid(2), {})).toEqual(err('NOT_FOUND'));
  expect(currentCursor(p)).toEqual(ok(2));
});

it('returns fixed input errors before a guarded path lookup', () => {
  const { currentCursor, listDeletions, listSessions, readEvents, resolveCitation } = archive;
  symlinkSync('missing', join(p.root, STATE_PATH));
  symlinkSync('missing', join(p.root, TOMBSTONES_PATH));
  expect(readEvents(p, '../x', {})).toEqual(err('BAD_INPUT'));
  expect(resolveCitation(p, '../x#1')).toEqual(err('BAD_INPUT'));
  expect(listSessions(p, { limit: 1_001 })).toEqual(err('LIMIT_TOO_LARGE'));
  expect(listDeletions(p, { afterCursor: -1 })).toEqual(err('BAD_INPUT'));
  expect(listDeletions(p, { forNotes: true } as object)).toEqual(err('BAD_INPUT'));
  expect(readEvents(p, sid(1), { limit: 1_001 })).toEqual(err('LIMIT_TOO_LARGE'));
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  expect(listSessions(p, proxy)).toEqual(err('BAD_INPUT'));
  expect(currentCursor({ ...p })).toEqual(err('NOT_ACTIVE'));
  expect(currentCursor(p)).toEqual(err('UNTRUSTED_FILE'));
});
