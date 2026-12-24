import * as contract from '@internal/contract';
import { expect, it } from 'vitest';

const sid = '0b7c2f1e-1d2a-4c3b-9e8f-5a6b7c8d9e0f';
const pid = '11111111-2222-4333-8444-555555555555';
const at = '2026-12-14T00:18:00.000Z';
const citation = `${sid}#42`;
const hash = 'a'.repeat(64);
const project = { schema: 1, project_id: pid, created_at: at, remote: null };
const header = {
  v: 1, type: 'session', session_id: sid, project_id: pid, cwd_rel: '.', git_branch: null,
  head_start: null, head_end: null, started_at: at, ended_at: null, last_event_at: at,
  title: '', event_count: 0, capture_seq: 0, cc_version: null,
  redaction: { rules: 'fixture', version: 1 }, redaction_floor: 1, status: 'open', forked_from: null,
};
const event = {
  seq: 1, ts: at, kind: 'user', agent: 'main', tool: null, tool_use_id: null, head: null,
  text: 'x'.repeat(8_000), truncated: false, redactions: 0, source_uid: `${sid}:0`,
};
const backfill = { 'project-folder': { after: { mtime_ms: 1, session_id: sid }, complete: false } };
const state = {
  published: 0, index_gen: 1, gen_record: 0, gen_feedback: 0, strings_redaction_floor: 0,
  hmac_key: hash, last_expiry_at: null, backfill,
  overflow: { after_session_id: sid, catchup_complete: false, backfill },
};
const src = {
  files: { main: {
    offset: 12, size: 13, mtime_ms: 1, fingerprint: hash, head_fingerprint: hash,
    tail_fingerprint: hash, last_seq: 1, open_tool_pairs: { toolu_1: true },
  } }, unknown_entries: 0, oversize_entries: 0,
};
const queue = { v: 1, event: 'Stop', session_id: sid, agent_id: null, checkout: 'l:feature.work', at };

it('holds the final contract names and derives the index names', () => {
  expect(contract).toHaveProperty('NAMES');
  expect(contract.NAMES).toMatchObject({
    dataDir: '.archive', project: 'project.json',
    anchor: 'archive-anchor', anchorPrefix: 'archive-',
    gitInstallLock: 'archive-install.lock', nonGitInstallLock: '.archive-install.lock',
    projectRootEnv: 'ARCHIVE_PROJECT_ROOT', internalEnv: 'ARCHIVE_INTERNAL',
    maintenanceLock: 'maint.db', queueDir: 'queue', queueOverflow: '.overflow',
    queueOverflowClaimed: '.overflow-claimed', queueTempPrefix: '.tmp-',
    captureWorkerCommand: 'capture-worker', curationWorkerCommand: 'curation-worker',
  });
  expect(contract.indexName(3)).toEqual(contract.ok('index-3.db'));
  expect(contract.indexName(-1)).toEqual(contract.err('BAD_INPUT'));
  expect(contract.PUBLISHED_PACKAGE_NAME).toBe('@dean0x/archive');
  expect(contract.CURATION_PACKAGE_NAME).toBe('@dean0x/curation');
  expect(contract.CLI_COMMAND_NAME).toBe('archive');
});

it('checks the forms of ids and refuses unsafe path components', () => {
  expect(contract).toHaveProperty('parseSessionId');
  expect(contract.parseSessionId(sid)).toEqual(contract.ok(sid));
  expect(contract.parseSessionId(sid.toUpperCase())).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseCitation(citation)).toEqual(contract.ok({ sessionId: sid, seq: 42 }));
  for (const invalid of [`${sid}#0`, `${sid}#01`, `${sid}#9007199254740992`, `../${citation}`]) {
    expect(contract.parseCitation(invalid)).toEqual(contract.err('BAD_INPUT'));
  }
  expect(contract.parseFeedbackId('fb-1')).toEqual(contract.ok('fb-1'));
  expect(contract.parseFeedbackId('fb-0')).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseAnchorSiblingName('archive-curation')).toEqual(contract.ok('archive-curation'));
  expect(contract.parseAnchorSiblingName(contract.NAMES.anchor)).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseSubagentFileName('agent-Agent_1.jsonl')).toEqual(contract.ok('Agent_1'));
  expect(contract.parseSubagentFileName('agent-../a.jsonl')).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseQueueName('1700000000000-ab12.json')).toEqual(contract.ok('1700000000000-ab12.json'));
  expect(contract.parseQueueName('.tmp-ab12')).toEqual(contract.err('BAD_INPUT'));
  expect(contract).toHaveProperty('parseIndexName');
  expect(contract.parseIndexName('index-3.db')).toEqual(contract.ok(3));
  expect(contract.parseIndexName('index-3.db-journal')).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseStagingName('index-1.123.ab12.tmp')).toEqual(contract.ok('index-1.123.ab12.tmp'));
  expect(contract.parseStagingName('../index-1.123.ab12.tmp')).toEqual(contract.err('BAD_INPUT'));
});

it('parses project version 1 with a UUID v4 and valid UTC dates', () => {
  expect(contract).toHaveProperty('parseProject');
  expect(contract.parseProject(project)).toEqual(contract.ok(project));
  expect(contract.parseProject({ ...project, project_id: pid.replace('-4333-', '-1333-') })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseProject({ ...project, created_at: '2026-02-30T00:00:00Z' })).toEqual(contract.err('BAD_INPUT'));
});

it('accepts only true for the optional managed field and refuses extra keys', () => {
  const managed = { ...project, managed: true };
  expect(contract.parseProject(managed)).toEqual(contract.ok(managed));
  for (const value of [false, null, undefined, 1, 'true']) {
    expect(contract.parseProject({ ...project, managed: value })).toEqual(contract.err('BAD_INPUT'));
  }
  expect(contract.parseProject({ ...managed, extra: true })).toEqual(contract.err('BAD_INPUT'));
});

it('accepts a valid consent path only on a managed record', () => {
  const consent_file = '/example/consent.json';
  const managed = { ...project, managed: true, consent_file };
  expect(contract.parseProject(managed)).toEqual(contract.ok(managed));
  expect(contract.parseProject({ ...project, consent_file })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseProject({ ...managed, extra: true })).toEqual(contract.err('BAD_INPUT'));
});

it('refuses invalid consent paths on a managed record', () => {
  for (const consent_file of ['', 'relative.json', '/control\n.json', `/${'x'.repeat(4096)}`, 1, null, undefined]) {
    expect(contract.parseProject({ ...project, managed: true, consent_file })).toEqual(contract.err('BAD_INPUT'));
  }
});

it('keeps durable cursors, generations, and progress but refuses malformed state and offsets', () => {
  expect(contract).toHaveProperty('parseState');
  expect(contract.parseState(state)).toEqual(contract.ok(state));
  expect(contract.parseState({ ...state, gen_record: -1 })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseState({ ...state, hmac_key: 'not-a-key' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseState({ ...state, backfill: { '..': backfill['project-folder'] } })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseSrc(src)).toEqual(contract.ok(src));
  expect(contract.parseSrc({ ...src, files: { '../main': src.files.main } })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseSrc({ ...src, files: { main: { ...src.files.main, offset: 14 } } })).toEqual(contract.err('BAD_INPUT'));
});

it('accepts the initial header and enforces text caps, source keys, and event seqs', () => {
  expect(contract).toHaveProperty('parseHeader');
  expect(contract.parseHeader(header)).toEqual(contract.ok(header));
  expect(contract.parseHeader({ ...header, event_count: 1 })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseHeader({ ...header, cwd_rel: '/absolute' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseHeader({ ...header, title: 'x'.repeat(121) })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseEvent(event)).toEqual(contract.ok(event));
  expect(contract.parseEvent({ ...event, text: `${event.text}x` })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseEvent({ ...event, kind: 'system' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseEvent({ ...event, seq: 0 })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseEvent({ ...event, agent: 'sub:../x' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseEvent({ ...event, source_uid: `h:${hash.slice(0, 32)}:1` }).ok).toBe(true);
  expect(contract.parseEvent({ ...event, source_uid: 'raw source text:0' })).toEqual(contract.err('BAD_INPUT'));
});

it('enforces tombstone reasons and feedback limits before accepting the record', () => {
  expect(contract).toHaveProperty('parseTombstone');
  const tombstone = { n: 1, session_id: sid, deleted_at: at, reason: 'forget' };
  expect(contract.parseTombstone(tombstone)).toEqual(contract.ok(tombstone));
  expect(contract.parseTombstone({ ...tombstone, reason: 'other' })).toEqual(contract.err('BAD_INPUT'));
  const feedback = { kind: 'item_loaded', item_id: 'fixture:23', session_id: sid, citation, note: '' };
  expect(contract.parseFeedbackInput(feedback)).toEqual(contract.ok(feedback));
  expect(contract.parseFeedbackInput({ ...feedback, id: 'fb-1', ts: at })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseFeedbackInput({ ...feedback, item_id: 'value with spaces' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseFeedbackInput({ ...feedback, note: 'x'.repeat(501) })).toEqual(contract.err('BAD_INPUT'));
});

it('parses stored feedback with an assigned id and UTC timestamp', () => {
  const event = {
    id: 'fb-1', ts: at, kind: 'item_applied', item_id: 'fixture:23',
    session_id: null, citation: null, note: '[DROPPED:redaction-error]',
  };
  expect(contract).toHaveProperty('parseFeedbackEvent');
  expect(contract.parseFeedbackEvent(event)).toEqual(contract.ok(event));
  for (const invalid of [
    { id: 'fb-0' }, { id: 'fb-01' }, { ts: '2026-02-30T00:00:00Z' },
    { item_id: 'with spaces' }, { note: 'x'.repeat(501) }, { extra: true },
  ]) {
    expect(contract.parseFeedbackEvent({ ...event, ...invalid })).toEqual(contract.err('BAD_INPUT'));
  }
});

it('accepts zero retention and preserves the distinction between missing and present old settings', () => {
  expect(contract).toHaveProperty('parseConfig');
  expect(contract.parseConfig({})).toEqual(contract.ok({}));
  expect(contract.parseConfig({ retention_days: 0 })).toEqual(contract.ok({ retention_days: 0 }));
  expect(contract.parseConfig({ retention_days: -1 })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseInstall({ autoMemoryEnabled: null, autoDreamEnabled: false })).toEqual(
    contract.ok({ autoMemoryEnabled: null, autoDreamEnabled: false }),
  );
  expect(contract.parseInstall({ autoDreamEnabled: false })).toEqual(contract.ok({ autoDreamEnabled: false }));
  expect(contract.parseInstall({ autoDreamEnabled: undefined })).toEqual(contract.err('BAD_INPUT'));
});

it('accepts the recorded hook entries of the install record and refuses a list that is malformed or too long', () => {
  const hook = { event: 'Stop', command: "'/usr/bin/node' '/opt/cli.js' hook Stop" };
  expect(contract.parseInstall({ autoDreamEnabled: false, hooks: [hook] })).toEqual(
    contract.ok({ autoDreamEnabled: false, hooks: [hook] }),
  );
  expect(contract.parseInstall({ hooks: [] })).toEqual(contract.ok({ hooks: [] }));
  const refused = [
    'Stop', [{ event: 'Other', command: 'c' }], [{ event: 'Stop', command: '' }], [{ event: 'Stop', command: 'a\nb' }],
    [{ event: 'Stop', command: 'c'.repeat(4097) }], [{ ...hook, extra: 1 }], [{ event: 'Stop' }],
    Array.from({ length: contract.INSTALL_HOOKS_MAX + 1 }, () => hook),
  ];
  for (const hooks of refused) expect(contract.parseInstall({ hooks })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseInstall({ hooks: Array.from({ length: contract.INSTALL_HOOKS_MAX }, () => hook) }).ok).toBe(true);
});

it('accepts only the six queue fields and refuses path data and invalid checkout names', () => {
  expect(contract).toHaveProperty('parseQueueItem');
  expect(contract.parseQueueItem(queue)).toEqual(contract.ok(queue));
  expect(contract.parseQueueItem({ ...queue, checkout: null }).ok).toBe(true);
  expect(contract.parseQueueItem({ ...queue, checkout: 'p' }).ok).toBe(true);
  for (const checkout of ['l:.', 'l:..', 'l:a/b', 'l:a\\b', `l:${'a'.repeat(65)}`]) {
    expect(contract.parseQueueItem({ ...queue, checkout })).toEqual(contract.err('BAD_INPUT'));
  }
  expect(contract.parseQueueItem({ ...queue, cwd: '/unexpected' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseQueueItem({ ...queue, path: '/unexpected' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseQueueItem({ ...queue, agent_id: '../x' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseQueueItem({ ...queue, event: 'not-an-event' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseQueueItem({ ...queue, [Symbol('extra')]: 1 })).toEqual(contract.err('BAD_INPUT'));
});

it('does not run an accessor and returns a fixed error for an unreadable object', () => {
  expect(contract).toHaveProperty('parseQueueItem');
  let called = false;
  const hostile = { ...queue, get session_id(): string { called = true; return sid; } };
  expect(contract.parseQueueItem(hostile)).toEqual(contract.err('BAD_INPUT'));
  expect(called).toBe(false);
  const { proxy, revoke } = Proxy.revocable(queue, {});
  revoke();
  expect(contract.parseQueueItem(proxy)).toEqual(contract.err('BAD_INPUT'));
});

it('checks the worker hint and parses only the hook fields the dispatcher uses', () => {
  expect(contract).toHaveProperty('parseWorkerPid');
  expect(contract.parseWorkerPid({ pid: 42, started_at: at })).toEqual(contract.ok({ pid: 42, started_at: at }));
  expect(contract.parseWorkerPid({ pid: 0, started_at: at })).toEqual(contract.err('BAD_INPUT'));
  const input = { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'agent_1', transcript_path: '/fixture.jsonl' };
  expect(contract.parseHookPayload({ ...input, transcript: 'raw input' })).toEqual(contract.ok(input));
  expect(contract.parseHookPayload({ ...input, agent_id: null })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseHookPayload({ hook_event_name: 'Stop', session_id: sid })).toEqual(
    contract.ok({ hook_event_name: 'Stop', session_id: sid, agent_id: null }),
  );
});

it.each(['startup', 'resume', 'clear', 'compact'])('keeps the %s source of a SessionStart payload', (source) => {
  const input = { hook_event_name: 'SessionStart', session_id: sid, agent_id: null };
  expect(contract.parseHookPayload({ ...input, source })).toEqual(contract.ok({ ...input, source }));
});

it.each([
  ['a number', 7],
  ['a list', ['startup']],
  ['null', null],
  ['an unknown string', 'other'],
  ['a string of another case', 'Startup'],
])('omits the source of a SessionStart payload when it is %s, and does not refuse the payload', (_name, source) => {
  const input = { hook_event_name: 'SessionStart', session_id: sid, agent_id: null };
  expect(contract.parseHookPayload({ ...input, source })).toEqual(contract.ok(input));
});

it('omits the source of every event other than SessionStart, and does not refuse the payload', () => {
  const input = { hook_event_name: 'Stop', session_id: sid, agent_id: null };
  expect(contract.parseHookPayload({ ...input, source: 'startup' })).toEqual(contract.ok(input));
});

it('does not run an accessor of the source', () => {
  const input = { hook_event_name: 'SessionStart', session_id: sid, agent_id: null };
  let called = false;
  const accessor = { ...input, get source(): string { called = true; return 'startup'; } };
  expect(contract.parseHookPayload(accessor)).toEqual(contract.err('BAD_INPUT'));
  expect(called).toBe(false);
});

it('enforces read and recall bounds and refuses project and path parameters', () => {
  expect(contract).toHaveProperty('parseCursorOptions');
  expect(contract.parseCursorOptions({})).toEqual(contract.ok({ afterCursor: 0, limit: 100 }));
  expect(contract.parseRecentSessionOptions({ limit: 51 })).toEqual(contract.err('LIMIT_TOO_LARGE'));
  expect(contract.parseReadEventsOptions({ limit: 1_001 })).toEqual(contract.err('LIMIT_TOO_LARGE'));
  expect(contract.parseSearchParams({ query: 'fixture', kinds: ['user'] })).toEqual(
    contract.ok({ query: 'fixture', limit: 5, kinds: ['user'] }),
  );
  expect(contract.parseSearchParams({ query: 'fixture', limit: 9 })).toEqual(contract.err('LIMIT_TOO_LARGE'));
  expect(contract.parseSearchParams({ query: 'x'.repeat(513) })).toEqual(contract.err('INPUT_TOO_LARGE'));
  expect(contract.parseSearchParams({ query: 'x '.repeat(17) })).toEqual(contract.err('INPUT_TOO_LARGE'));
  expect(contract.parseSearchParams({ query: 'fixture', since: '2026-12-14', path: '/' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseSearchParams({ query: 'fixture', since: '2026-12-14' }).ok).toBe(true);
  expect(contract.parseSearchParams({ query: 'fixture', until: '2026-02-30' })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseShowParams({ citation: '0b7c2f1e#42', context: 20 })).toEqual(
    contract.ok({ citation: '0b7c2f1e#42', context: 20 }),
  );
  expect(contract.parseShowParams({ citation, context: 21 })).toEqual(contract.err('LIMIT_TOO_LARGE'));
  expect(contract.parseShowParams({ citation, project: 'unexpected' })).toEqual(contract.err('BAD_INPUT'));
});
