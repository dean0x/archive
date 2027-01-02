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

it.each(['/example/consent.json', 'C:\\example\\consent.json', 'd:\\consent.json'])('accepts consent path %s only on a managed record', consent_file => {
  const managed = { ...project, managed: true, consent_file };
  expect(contract.parseProject(managed)).toEqual(contract.ok(managed));
  expect(contract.parseProject({ ...project, consent_file })).toEqual(contract.err('BAD_INPUT'));
  expect(contract.parseProject({ ...managed, extra: true })).toEqual(contract.err('BAD_INPUT'));
});

it('refuses invalid consent paths on a managed record', () => {
  for (const consent_file of ['', 'relative.json', 'C:relative.json', 'C:\\control\n.json', '/control\n.json', `/${'x'.repeat(4096)}`, 1, null, undefined]) {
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
  expect(contract.parseRecentSessionOptions({ forNotes: true })).toEqual(contract.ok({ limit: 10, forNotes: true }));
  expect(contract.parseRecentSessionOptions({ limit: 3, forNotes: false })).toEqual(contract.ok({ limit: 3 }));
  expect([undefined, null, 1, 'true', {}].map(forNotes => contract.parseRecentSessionOptions({ forNotes })))
    .toEqual(Array.from({ length: 5 }, () => contract.err('BAD_INPUT')));
  expect(contract.parseSessionIds([])).toEqual(contract.ok([]));
  expect(contract.parseSessionIds([sid, sid])).toEqual(contract.ok([sid, sid]));
  expect(contract.parseSessionIds(Array.from({ length: 1_000 }, () => sid))).toMatchObject({ ok: true });
  expect(contract.parseSessionIds(Array.from({ length: 1_001 }, () => sid))).toEqual(contract.err('LIMIT_TOO_LARGE'));
  const gone = Proxy.revocable([], {});
  gone.revoke();
  const hostile = [sid, undefined, null, {}, [1], [sid.toUpperCase()], new Array<string>(2), gone.proxy];
  expect(hostile.map(input => contract.parseSessionIds(input)))
    .toEqual(hostile.map(() => contract.err('BAD_INPUT')));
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

it('takes forNotes for a session list only where the caller allows it', () => {
  expect(contract.parseCursorOptions({ forNotes: true }, true))
    .toEqual(contract.ok({ afterCursor: 0, limit: 100, forNotes: true }));
  expect(contract.parseCursorOptions({ afterCursor: 2, forNotes: false }, true))
    .toEqual(contract.ok({ afterCursor: 2, limit: 100 }));
  expect([undefined, null, 1, 'true', {}].map(forNotes => contract.parseCursorOptions({ forNotes }, true)))
    .toEqual(Array.from({ length: 5 }, () => contract.err('BAD_INPUT')));
  expect([true, false].map(forNotes => contract.parseCursorOptions({ forNotes })))
    .toEqual([contract.err('BAD_INPUT'), contract.err('BAD_INPUT')]);
});

const refused = contract.err('BAD_INPUT');
const times = <T>(length: number, item: T): T[] => Array.from({ length }, () => item);
const hex32 = 'b'.repeat(32);

it('pins the full list of source keys and reserved keys, so a rename fails', () => {
  expect(contract.SOURCE_KEYS).toEqual([
    'claude-code', 'codex', 'opencode', 'goose', 'pi', 'kimi-code', 'qwen-code', 'gemini-cli', 'crush', 'cline', 'aider',
    'copilot-cli',
  ]);
  expect(contract.RESERVED_KEYS).toEqual([
    'grok-build', 'antigravity', 'factory-droid', 'cursor', 'devin', 'amp', 'windsurf', 'kiro-cli', 'junie', 'augment',
  ]);
});

it('takes a source key only from the built-in list', () => {
  for (const key of contract.SOURCE_KEYS) expect(contract.parseAgentKey(key)).toEqual(contract.ok(key));
  for (const other of [...contract.RESERVED_KEYS, 'my-agent', 'Codex', '', 1, null, ['codex']]) {
    expect(contract.parseAgentKey(other)).toEqual(refused);
  }
});

it('refuses a built-in key, a reserved key and a malformed name as an added agent', () => {
  for (const name of ['my-agent', 'ab', `a${'1'.repeat(31)}`]) expect(contract.parseAddedAgent(name)).toEqual(contract.ok(name));
  for (const name of [
    ...contract.SOURCE_KEYS, ...contract.RESERVED_KEYS,
    '', 'a', 'a'.repeat(33), 'My-agent', '1agent', '-agent', 'my_agent', 'my agent', 'my-agent\n', 1, null, undefined,
  ]) {
    expect(contract.parseAddedAgent(name)).toEqual(refused);
  }
});

it('names the new files and the variable of the start reason', () => {
  expect(contract.NAMES).toMatchObject({
    agentSuffix: '.agent.json', agentsFile: 'agents.json', agentsCache: 'agents-cache.json', heldFile: 'held.jsonl',
    wakeFlag: 'wake', machineDir: '.archive-machine', machineFile: 'machine.json', startReasonEnv: 'ARCHIVE_START_REASON',
  });
});

const sideFile = {
  v: 1, agent: 'codex', way: 'reader', native_id: '0199a213-81c0-7800-8aa1-bbab2a035a53',
  product_version: '0.180.0', reader: '1', tools: '1', copy_of: null, parent: null,
  imported: [[1, 4]], prompts: [[5, 1, 'typed'], [7, 4, 'later']], estimated: [[2, 2]], replaced: [[9, 3]], undone: [[8, 9]],
  unknown: [{ type: 'event_msg/new_row', count: 2, first: 0, bytes: 120 }],
  dropped: { pictures: 1, encoded: 0, reasoning: 2, results_without_call: 0 }, notes: 'yes',
};

it('parses a side file of a reader and of archive add', () => {
  expect(contract.parseSideFile(sideFile)).toEqual(contract.ok(sideFile));
  const added = {
    ...sideFile, agent: 'my-agent', way: 'add', native_id: `h:${hex32}`, product_version: null, reader: null, tools: null,
    copy_of: sid, parent: sid, imported: [], prompts: [[1, 1, 'claimed'], [2, 1, 'first'], [3, 1, 'no']], estimated: [], replaced: [],
    undone: [], unknown: [{ type: `h:${hex32}`, count: 1, first: 3, bytes: 0 }], notes: 'skip',
  };
  expect(contract.parseSideFile(added)).toEqual(contract.ok(added));
});

it('keeps the agent of a side file that has a field or a key of a later version', () => {
  const later = {
    ...sideFile, position: { time: at, id: 'row-1' }, dropped: { ...sideFile.dropped, videos: 1 },
    unknown: [{ ...sideFile.unknown[0], last: 9 }],
  };
  expect(contract.parseSideFile(later)).toEqual(contract.ok(sideFile));
  expect(contract.parseSideFile({ ...sideFile, agent: 'later-agent' }).ok).toBe(true);
});

it('refuses a side file of another version, with a missing field or with damaged content', () => {
  for (const version of [2, 0, '1', null, undefined]) expect(contract.parseSideFile({ ...sideFile, v: version })).toEqual(refused);
  for (const field of Object.keys(sideFile)) {
    expect(contract.parseSideFile({ ...sideFile, [field]: undefined })).toEqual(refused);
  }
  for (const input of [null, [], 'text', 1, [sideFile]]) expect(contract.parseSideFile(input)).toEqual(refused);
});

it.each([
  ['agent', 'Codex'], ['agent', ''], ['way', 'hook'], ['notes', 'no'], ['copy_of', 'run-42'], ['parent', 'run-42'],
  ['native_id', ''], ['native_id', 'two words'], ['native_id', 'a\nb'], ['native_id', '../up'], ['native_id', 'a'.repeat(201)],
  ['native_id', `h:${'b'.repeat(31)}`],
  ['product_version', ''], ['product_version', 'a\u0007'], ['product_version', '1'.repeat(41)], ['reader', 1],
  ['tools', '1'.repeat(41)],
  ['imported', {}], ['imported', [[0, 1]]], ['imported', [[2, 1]]], ['imported', [[1]]], ['imported', [[1, 2, 3]]],
  ['estimated', [['1', 2]]], ['undone', [1, 2]], ['replaced', [[1, 0]]], ['replaced', [[1]]],
  ['prompts', [[1, 0, 'typed']]], ['prompts', [[1, 5, 'typed']]], ['prompts', [[1, 1, 'user']]], ['prompts', [[0, 1, 'typed']]],
  ['prompts', [[1, 1]]], ['prompts', [[1, 1, 'typed', 1]]],
  ['unknown', [{ type: 'a\nb', count: 1, first: 0, bytes: 1 }]], ['unknown', [{ type: 'x'.repeat(65), count: 1, first: 0, bytes: 1 }]],
  ['unknown', [{ type: 'new_row', count: 0, first: 0, bytes: 1 }]], ['unknown', [{ type: 'new_row', count: 1, first: 0 }]],
  ['dropped', { pictures: -1, encoded: 0, reasoning: 0, results_without_call: 0 }], ['dropped', { pictures: 0 }],
])('refuses a side file with a bad %s: %j', (field, value) => {
  expect(contract.parseSideFile({ ...sideFile, [field]: value })).toEqual(refused);
});

it('takes the longest native id and version of a side file', () => {
  expect(contract.parseSideFile({ ...sideFile, native_id: 'a'.repeat(200), product_version: '1'.repeat(40) }).ok).toBe(true);
});

it.each([
  ['imported', 1_000, [1, 1]],
  ['prompts', 20_000, [1, 1, 'typed']],
  ['estimated', 1_000, [1, 1]],
  ['replaced', 10_000, [2, 1]],
  ['undone', 1_000, [1, 1]],
  ['unknown', 100, { type: 'new_row', count: 1, first: 0, bytes: 1 }],
])('refuses a %s list of a side file that holds more than %d entries', (field, max, item) => {
  expect(contract.parseSideFile({ ...sideFile, [field]: times(max, item) }).ok).toBe(true);
  expect(contract.parseSideFile({ ...sideFile, [field]: times(max + 1, item) })).toEqual(refused);
});

const decision = { v: 1, agents: { codex: { since: at, scope: 'from-update' } }, off: [] };

it('parses a decision file and keeps a source key that this version does not know', () => {
  expect(contract.parseDecisionFile(decision)).toEqual(contract.ok(decision));
  const later = {
    v: 1, agents: { codex: { since: at, scope: 'all' }, 'later-agent': { since: at, scope: 'all' } },
    off: ['goose', 'another-later-agent'],
  };
  expect(contract.parseDecisionFile(later)).toEqual(contract.ok(later));
});

it.each<[string, unknown]>([
  ['damaged content', '{"v":1,'],
  ['a list in place of the object', [decision]],
  ['another version', { ...decision, v: 2 }],
  ['a version of another type', { ...decision, v: '1' }],
  ['an unknown field', { ...decision, extra: true }],
  ['an unknown field of an agent', { ...decision, agents: { codex: { since: at, scope: 'all', extra: 1 } } }],
  ['no off list', { v: 1, agents: {} }],
  ['a list of agents', { ...decision, agents: [] }],
  ['a malformed agent name', { ...decision, agents: { 'Not A Key': { since: at, scope: 'all' } } }],
  ['a prototype key', { ...decision, agents: JSON.parse(`{"__proto__":{"since":"${at}","scope":"all"}}`) as unknown }],
  ['a date that does not exist', { ...decision, agents: { codex: { since: '2026-02-30T00:00:00Z', scope: 'all' } } }],
  ['a local time', { ...decision, agents: { codex: { since: '2026-12-29T09:00:00+02:00', scope: 'all' } } }],
  ['an unknown scope', { ...decision, agents: { codex: { since: at, scope: 'none' } } }],
  ['an off value that is no list', { ...decision, off: 'codex' }],
  ['a malformed name in the off list', { ...decision, off: ['Codex'] }],
])('refuses a decision file with %s', (_name, input) => {
  expect(contract.parseDecisionFile(input)).toEqual(refused);
});

it('refuses a decision file with more than 100 agents or off entries', () => {
  const agents = (count: number) => Object.fromEntries(times(count, decision.agents.codex).map((value, i) => [`agent-${i}`, value]));
  expect(contract.parseDecisionFile({ ...decision, agents: agents(100), off: times(100, 'codex') }).ok).toBe(true);
  expect(contract.parseDecisionFile({ ...decision, agents: agents(101) })).toEqual(refused);
  expect(contract.parseDecisionFile({ ...decision, off: times(101, 'codex') })).toEqual(refused);
});

const machineProject = { id: pid, root: '/work/shop', store: '/work/shop/.archive' };
const machineEntry = {
  agent: 'codex', kind: 'mcp', way: 'insert', file: '/home/dev/.codex/config.json',
  text: '"archive": {\n  "command": "node"\n}', backup: '/home/dev/.codex/config.json.backup',
};
const machine = { v: 1, projects: [machineProject], entries: [machineEntry] };

it('parses a machine file, also an entry with no backup', () => {
  expect(contract.parseMachineFile(machine)).toEqual(contract.ok(machine));
  const command = { ...machine, entries: [{ ...machineEntry, kind: 'hook', way: 'command', backup: null }] };
  expect(contract.parseMachineFile(command)).toEqual(contract.ok(command));
  const file = { v: 1, projects: [], entries: [{ ...machineEntry, way: 'file' }] };
  expect(contract.parseMachineFile(file)).toEqual(contract.ok(file));
});

it.each<[string, unknown]>([
  ['damaged content', '{"v":1,'],
  ['no content', null],
  ['another version', { ...machine, v: 2 }],
  ['an unknown field', { ...machine, extra: true }],
  ['an unknown field of a project', { ...machine, projects: [{ ...machineProject, managed: true }] }],
  ['an unknown field of an entry', { ...machine, entries: [{ ...machineEntry, extra: 1 }] }],
  ['no entries', { v: 1, projects: [] }],
  ['a project id of another form', { ...machine, projects: [{ ...machineProject, id: 'shop' }] }],
  ['a relative root', { ...machine, projects: [{ ...machineProject, root: 'work/shop' }] }],
  ['a root that goes up', { ...machine, projects: [{ ...machineProject, root: '/work/../shop' }] }],
  ['a store with a dot part', { ...machine, projects: [{ ...machineProject, store: '/work/./shop' }] }],
  ['a store with a control character', { ...machine, projects: [{ ...machineProject, store: '/work\n/shop' }] }],
  ['a path over the limit', { ...machine, projects: [{ ...machineProject, root: `/${'x'.repeat(4096)}` }] }],
  ['a malformed agent name', { ...machine, entries: [{ ...machineEntry, agent: 'Codex' }] }],
  ['an unknown kind', { ...machine, entries: [{ ...machineEntry, kind: 'rule' }] }],
  ['an unknown way', { ...machine, entries: [{ ...machineEntry, way: 'append' }] }],
  ['a relative file', { ...machine, entries: [{ ...machineEntry, file: 'config.json' }] }],
  ['an empty text', { ...machine, entries: [{ ...machineEntry, text: '' }] }],
  ['a text over the limit', { ...machine, entries: [{ ...machineEntry, text: 'x'.repeat(65_537) }] }],
  ['a relative backup', { ...machine, entries: [{ ...machineEntry, backup: 'config.backup' }] }],
])('refuses a machine file with %s', (_name, input) => {
  expect(contract.parseMachineFile(input)).toEqual(refused);
});

it('refuses a machine file with more than 1,000 projects or 100 entries', () => {
  expect(contract.parseMachineFile({ v: 1, projects: times(1_000, machineProject), entries: times(100, machineEntry) }).ok).toBe(true);
  expect(contract.parseMachineFile({ ...machine, projects: times(1_001, machineProject) })).toEqual(refused);
  expect(contract.parseMachineFile({ ...machine, entries: times(101, machineEntry) })).toEqual(refused);
});

it('parses the two forms of a held line', () => {
  for (const line of [{ v: 1, session_id: sid, digests: [hash] }, { v: 1, session_id: sid, digests: [] }, { v: 1, let_in: sid }]) {
    expect(contract.parseHeldLine(line)).toEqual(contract.ok(line));
  }
});

it.each<[string, unknown]>([
  ['another version', { v: 2, let_in: sid }],
  ['no version', { let_in: sid }],
  ['no content', {}],
  ['a let-in id of another form', { v: 1, let_in: 'run-42' }],
  ['both forms in one line', { v: 1, let_in: sid, session_id: sid, digests: [] }],
  ['an unknown field', { v: 1, let_in: sid, extra: 1 }],
  ['a session id of another form', { v: 1, session_id: '0b7c2f1e', digests: [] }],
  ['no digest list', { v: 1, session_id: sid }],
  ['a digest that is plain text', { v: 1, session_id: sid, digests: ['Use tabs in this project.'] }],
  ['more than 20 digests', { v: 1, session_id: sid, digests: times(21, hash) }],
])('refuses a held line with %s', (_name, input) => {
  expect(contract.parseHeldLine(input)).toEqual(refused);
});

it('takes 20 digests in one held line', () => {
  expect(contract.parseHeldLine({ v: 1, session_id: sid, digests: times(20, hash) }).ok).toBe(true);
});
