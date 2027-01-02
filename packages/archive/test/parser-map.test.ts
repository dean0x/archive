import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { err } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import {
  captureSession, eventsFileText, headerFileText, storedEvents, storedOffsets,
} from '../../../tests/helpers/session-capture.js';
import {
  appendSourceFile, assistantEntry, jsonl, resultEntry, sourceFolder, summaryEntry, text, thinking, time, toolUse,
  userEntry, uuid, writeSourceFile, inProcessRunner,
} from '../../../tests/helpers/transcript.js';
import { IMAGE_DROP, mapEntry, normalizeTime } from '../src/parser/map.js';
import { parseSession } from '../src/parser/session.js';
import { checkActiveProject } from '../src/project.js';
import { REDACTION_DROP } from '../src/redact/runner.js';
import type { RedactionRunner } from '../src/redact/runner.js';
import { findHeader } from '../src/store/headers.js';
import { repairAtStart } from '../src/store/repair.js';
import { RULE_SAMPLES } from './fixtures/rule-samples.js';

let p: ProjectRef;
let folder: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
  folder = sourceFolder();
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(folder, { recursive: true });
});

const sources = (path: string) => [{ key: 'main', path }];
const HEAD = 'a'.repeat(40);
const SECRET = RULE_SAMPLES['age-secret-key']?.text ?? '';

it('maps a user prompt and the blocks of a user entry, and an image becomes its marker', () => {
  expect(mapEntry(userEntry(1, 'a prompt')).blocks).toEqual([{ type: 'text', index: 0, kind: 'user', text: 'a prompt' }]);
  const mixed = mapEntry(userEntry(1, [text('look'), { type: 'image', source: { data: 'x' } }]));
  expect(mixed.blocks).toEqual([
    { type: 'text', index: 0, kind: 'user', text: 'look' },
    { type: 'text', index: 1, kind: 'user', text: IMAGE_DROP },
  ]);
});

it('drops thinking blocks and keeps the block index of the blocks after them', () => {
  const mapped = mapEntry(assistantEntry(2, [
    thinking('private'), text('answer'), toolUse('tu_1', 'Bash', { command: 'ls' }), { type: 'redacted_thinking', data: 'x' },
  ]));
  expect(mapped.unknown).toBe(false);
  expect(mapped.uuid).toBe(uuid(2));
  expect(mapped.blocks).toEqual([
    { type: 'text', index: 1, kind: 'assistant', text: 'answer' },
    { type: 'tool_use', index: 2, id: 'tu_1', name: 'Bash', input: { command: 'ls' } },
  ]);
});

it('maps a tool result with a string or with nested blocks', () => {
  expect(mapEntry(resultEntry(3, 'tu_1', 'output')).blocks).toEqual([
    { type: 'tool_result', index: 0, id: 'tu_1', text: 'output' },
  ]);
  const nested = mapEntry(resultEntry(3, 'tu_1', [text('one'), { type: 'image', source: {} }, text('two')]));
  expect(nested.blocks).toEqual([{ type: 'tool_result', index: 0, id: 'tu_1', text: `one\n${IMAGE_DROP}\ntwo` }]);
});

it('maps a summary entry, a compact summary and a meta entry to their kinds', () => {
  expect(mapEntry(summaryEntry('what was done')).blocks).toEqual([{ type: 'text', index: 0, kind: 'summary', text: 'what was done' }]);
  expect(mapEntry(userEntry(4, 'the summary', { isCompactSummary: true })).blocks[0]).toMatchObject({ kind: 'summary' });
  expect(mapEntry(userEntry(5, 'a caveat', { isMeta: true })).blocks[0]).toMatchObject({ kind: 'system' });
  expect(mapEntry({ type: 'system', uuid: uuid(6), content: 'a system line' }).blocks).toEqual([
    { type: 'text', index: 0, kind: 'system', text: 'a system line' },
  ]);
});

const rawUser = (content: string | readonly Record<string, unknown>[], flags: Record<string, unknown> = {}) =>
  ({ type: 'user', message: { content }, ...flags });

const commandText = '<command-message>review</command-message>\n<command-args>check the list</command-args>';

it.each([
  ['typed', { origin: { kind: 'human' }, promptSource: 'typed' }, 'user'],
  ['queued', { origin: { kind: 'human' }, promptSource: 'queued' }, 'user'],
  ['suggestion', { origin: { kind: 'human' }, promptSource: 'suggestion_accepted' }, 'user'],
  ['notice', { origin: { kind: 'task-notification' }, promptSource: 'system' }, 'system'],
  ['headless', { promptSource: 'sdk', entrypoint: 'sdk-cli' }, 'system'],
  ['peer', { origin: { kind: 'peer' }, isMeta: true, promptSource: 'system' }, 'system'],
  ['idle notice', { isMeta: true }, 'system'],
  ['image size note', { isMeta: true }, 'system'],
  ['compact summary', { isCompactSummary: true }, 'summary'],
  ['shell input', {}, 'system'],
  ['shell output', {}, 'system'],
  ['malformed origin', { origin: 'human' }, 'system'],
  ['marked human', { origin: { kind: 'human' }, isMeta: true }, 'system'],
] as const)('classifies %s text by its source', (_label, flags, kind) => {
  expect(mapEntry(rawUser('check the list', flags)).blocks).toMatchObject([{ kind, text: 'check the list' }]);
});

it.each(['command-message', 'command-name'])('keeps the command args and the rest of a %s entry apart', tag => {
  const prefix = `<${tag}>review</${tag}>\n`;
  const content = `${prefix}<command-args>first\n</command-args>second</command-args>\nlast`;
  expect(mapEntry(rawUser(content, { isMeta: false })).blocks).toEqual([
    { type: 'text', index: 0, kind: 'system', text: `${prefix}\nlast` },
    { type: 'text', index: 1, kind: 'user', text: 'first\n</command-args>second' },
  ]);
});

it.each(['<command-message>compact</command-message>', '<command-name>review</command-name><command-args> </command-args>']) (
  'keeps a command with no args as system text', content => {
    expect(mapEntry(rawUser(content)).blocks).toMatchObject([{ kind: 'system' }]);
  },
);

it.each([
  [commandText, { origin: { kind: 'peer' } }],
  [commandText, { origin: { kind: 'task-notification' } }],
  [commandText, { origin: null }],
  [commandText, { isMeta: true }],
  [commandText, { isCompactSummary: false }],
  [`\n${commandText}`, {}],
  [`Shell output: ${commandText}`, {}],
] as const)('does not take user args from %s with flags %j', (content, flags) => {
  expect(mapEntry(rawUser(content, flags)).blocks).toMatchObject([{ kind: 'system', text: content }]);
});

it('keeps a system local command as system text', () => {
  expect(mapEntry({ type: 'system', subtype: 'local_command', content: commandText }).blocks)
    .toMatchObject([{ kind: 'system', text: commandText }]);
});

const queued = (kind: string, prompt: unknown) => ({
  type: 'attachment', attachment: { type: 'queued_command', origin: { kind }, prompt },
});

it.each([
  ['human', 'check the list', 'user'],
  ['task-notification', [text('check the list')], 'system'],
  ['peer', commandText, 'system'],
] as const)('classifies a queued %s prompt', (origin, prompt, kind) => {
  expect(mapEntry(queued(origin, prompt))).toMatchObject({ unknown: false, blocks: [{ kind }] });
});

it('counts unknown queued prompt forms and other attachment types as unknown', () => {
  for (const entry of [queued('human', { text: 'check the list' }), queued('human', [text('check'), { type: 'image' }]),
    { type: 'attachment', attachment: { type: 'other', prompt: 'check the list' } }]) {
    expect(mapEntry(entry)).toMatchObject({ unknown: true, blocks: [] });
  }
});

it('gives command args a stable source uid after all content blocks', async () => {
  const content = [text('<command-name>review</command-name><command-args>check'), text('the list</command-args>'), thinking('skip')];
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([rawUser(content, { uuid: uuid(1) })]));
  await captureSession(p, SESSION, { sources: sources(path) });
  await captureSession(p, SESSION, { sources: sources(path) });
  expect(storedEvents(p, SESSION).map(event => [event.kind, event.text, event.source_uid])).toEqual([
    ['system', '<command-name>review</command-name>', `${uuid(1)}:0`],
    ['user', 'check\nthe list', `${uuid(1)}:3`],
  ]);
});

it('counts a form that it does not know, and keeps the blocks that it knows', () => {
  expect(mapEntry({ type: 'mystery' })).toMatchObject({ unknown: true, blocks: [] });
  expect(mapEntry('text')).toMatchObject({ unknown: true, blocks: [] });
  expect(mapEntry({ type: 'user', uuid: uuid(1) })).toMatchObject({ unknown: true, blocks: [] });
  expect(mapEntry(userEntry(1, 'x', { message: { role: 'user', content: 42 } }))).toMatchObject({ unknown: true });
  const partly = mapEntry(assistantEntry(2, [{ type: 'document', source: {} }, text('kept')]));
  expect(partly).toMatchObject({ unknown: true, blocks: [{ index: 1, text: 'kept' }] });
  expect(mapEntry(assistantEntry(2, [toolUse('t'.repeat(201), 'Read', {})]))).toMatchObject({ unknown: true, blocks: [] });
});

it('does not count the entries that carry no conversation', () => {
  expect(mapEntry({ type: 'file-history-snapshot', messageId: 'x' })).toMatchObject({ unknown: false, blocks: [] });
  expect(mapEntry({ type: 'queue-operation' })).toMatchObject({ unknown: false, blocks: [] });
  expect(mapEntry(userEntry(1, '   '))).toMatchObject({ unknown: false, blocks: [] });
});

it('turns an entry time into the UTC form of the record and refuses other text', () => {
  expect(normalizeTime('2026-12-14T02:00:00+02:00')).toBe('2026-12-14T00:00:00.000Z');
  expect(normalizeTime('2026-12-14T00:00:00Z')).toBe('2026-12-14T00:00:00.000Z');
  for (const bad of ['yesterday', '2026-13-45T00:00:00Z', '', 42, undefined, `2026-12-14T00:00:00Z${' '.repeat(80)}`]) {
    expect(normalizeTime(bad)).toBeUndefined();
  }
});

it('stores one event for each kept block, with the fields of the record', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([
    userEntry(1, 'question', {}, p.root),
    assistantEntry(2, [thinking('private'), text('answer'), toolUse('tu_1', 'Bash', { command: 'ls' })], {}, p.root),
    resultEntry(3, 'tu_1', 'listing', p.root),
    summaryEntry('a summary'),
  ]));
  await captureSession(p, SESSION, { sources: sources(path), head: HEAD });
  const events = storedEvents(p, SESSION);
  expect(events.map(event => [event.kind, event.text])).toEqual([
    ['user', 'question'], ['assistant', 'answer'], ['tool_use', '{"command":"ls"}'], ['tool_result', 'listing'],
    ['summary', 'a summary'],
  ]);
  expect(events[2]).toMatchObject({
    agent: 'main', tool: 'Bash', tool_use_id: 'tu_1', head: HEAD, ts: time(2), source_uid: `${uuid(2)}:2`, redactions: 0,
  });
  expect(events[3]).toMatchObject({ tool: 'Bash', tool_use_id: 'tu_1', source_uid: `${uuid(3)}:0` });
  expect(events[4]?.source_uid).toMatch(/^h:[0-9a-f]{32}:0$/u);
});

it('counts unknown entries and goes on with the lines after them', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([
    '{not json', JSON.stringify({ type: 'mystery' }), '', userEntry(1, 'still captured', {}, p.root),
  ]));
  await captureSession(p, SESSION, { sources: sources(path) });
  expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['still captured']);
  expect(storedOffsets(p, SESSION)).toMatchObject({ unknown_entries: 2, oversize_entries: 0 });
});

it('gives equal summary lines at two places two events, and no event again on the next run', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([summaryEntry('same'), userEntry(1, 'turn', {}, p.root), summaryEntry('same')]));
  await captureSession(p, SESSION, { sources: sources(path) });
  appendSourceFile(path, jsonl([userEntry(2, 'next', {}, p.root)]));
  await captureSession(p, SESSION, { sources: sources(path) });
  const events = storedEvents(p, SESSION);
  expect(events.map(event => event.text)).toEqual(['same', 'turn', 'same', 'next']);
  expect(new Set(events.map(event => event.source_uid)).size).toBe(4);
});

it('stores the events of a subagent file with the sub tag and refuses a bad agent file name', async () => {
  const main = writeSourceFile(folder, 'a.jsonl', jsonl([userEntry(1, 'main turn', {}, p.root)]));
  const agent = writeSourceFile(folder, 'agent-Ab_9.jsonl', jsonl([assistantEntry(10, [text('agent turn')], {}, p.root)]));
  await captureSession(p, SESSION, { sources: [{ key: 'agent-Ab_9.jsonl', path: agent }, { key: 'main', path: main }] });
  expect(storedEvents(p, SESSION).map(event => [event.agent, event.text])).toEqual([
    ['main', 'main turn'], ['sub:Ab_9', 'agent turn'],
  ]);

  const request = { p, sessionId: OTHER_SESSION, head: null, endedAt: null, runner: { redact: () => Promise.reject(new Error('unused')), close: () => undefined } };
  for (const key of ['agent-.jsonl', 'agent-a b.jsonl', '../agent-x.jsonl', 'agent-x.json', 'other']) {
    expect(await parseSession({ ...request, sources: [{ key, path: main }] })).toEqual(err('BAD_INPUT'));
  }
  expect(await parseSession({ ...request, sources: [{ key: 'main', path: main }, { key: 'main', path: main }] })).toEqual(err('BAD_INPUT'));
});

it('sets the header of a new session from the first entries', async () => {
  const prompt = `Fix the\n\n  bug   ${'x'.repeat(200)}`;
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([
    userEntry(1, prompt, { gitBranch: 'feature/x', forkedFrom: { sessionId: OTHER_SESSION, messageUuid: uuid(0) } }, join(p.root, 'pkg', 'app')),
    userEntry(2, 'second', { cwd: '/elsewhere', gitBranch: 'other' }, p.root),
  ]));
  await captureSession(p, SESSION, { sources: sources(path), head: HEAD });
  const header = unwrap(findHeader(p, SESSION));
  expect(header).toMatchObject({
    cwd_rel: 'pkg/app', git_branch: 'feature/x', head_start: HEAD, head_end: HEAD, started_at: time(1),
    cc_version: '2.0.14', forked_from: OTHER_SESSION, status: 'open', event_count: 2,
  });
  expect(header.title).toBe(`Fix the bug ${'x'.repeat(108)}`);
});

it('uses the root for a start folder outside the root, for the root itself and for an unusable name', async () => {
  const cwds = ['/elsewhere/project', join(p.root, '..', 'outside'), 'relative/path', p.root, `${p.root}/a\nb`];
  for (const [index, cwd] of cwds.entries()) {
    const path = writeSourceFile(folder, `case-${index}.jsonl`, jsonl([userEntry(1, 'x', {}, cwd)]));
    const parsed = unwrap(await parseSession({
      p, sessionId: SESSION, sources: sources(path), head: null, endedAt: null, runner: inProcessRunner,
    }));
    expect(parsed.batch?.meta.cwd_rel).toBe('.');
  }
});

it('stores no raw secret in an event, the title, the start folder or the branch', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([
    userEntry(1, `use ${SECRET} now`, { gitBranch: `branch-${SECRET}` }, `${p.root}/${SECRET}`),
    assistantEntry(2, [toolUse('tu_1', 'Bash', { command: `echo ${SECRET}` })], {}, p.root),
  ]));
  await captureSession(p, SESSION, { sources: sources(path) });
  expect(eventsFileText(p, SESSION)).not.toContain(SECRET);
  expect(headerFileText(p, SESSION)).not.toContain(SECRET);
  expect(eventsFileText(p, SESSION)).toContain('[REDACTED:');
  expect(headerFileText(p, SESSION)).toContain('[REDACTED:');
  expect(storedEvents(p, SESSION)[0]?.redactions).toBeGreaterThan(0);
});

it('fails closed when the runner fails: the raw text is never stored', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([userEntry(1, `use ${SECRET}`, { gitBranch: SECRET }, p.root)]));
  const failing: RedactionRunner[] = [
    { redact: () => Promise.reject(new Error(SECRET)), close: () => undefined },
    { redact: () => Promise.resolve(err('INTERNAL')), close: () => undefined },
  ];
  for (const runner of failing) {
    const parsed = unwrap(await parseSession({ p, sessionId: SESSION, sources: sources(path), head: null, endedAt: null, runner }));
    expect(parsed.batch?.events.map(event => event.text)).toEqual([REDACTION_DROP.text]);
    expect(JSON.stringify(parsed.batch)).not.toContain(SECRET);
  }
});

it('reopens an ended session at new events and ends it at a SessionEnd', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([userEntry(1, 'one', {}, p.root)]));
  await captureSession(p, SESSION, { sources: sources(path) });
  expect((await captureSession(p, SESSION, { sources: sources(path) })).parsed.batch).toBeUndefined();

  const ended = await captureSession(p, SESSION, { sources: sources(path), endedAt: '2026-12-14T01:00:00Z' });
  expect(ended.written).toMatchObject({ outcome: 'status', appended: 0 });
  expect(unwrap(findHeader(p, SESSION))).toMatchObject({ status: 'ended', ended_at: '2026-12-14T01:00:00Z' });

  appendSourceFile(path, jsonl([userEntry(2, 'two', {}, p.root)]));
  await captureSession(p, SESSION, { sources: sources(path) });
  expect(unwrap(findHeader(p, SESSION))).toMatchObject({ status: 'open', event_count: 2 });
});

it('writes nothing for a session that has no event', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([{ type: 'file-history-snapshot' }, '{broken']));
  const result = await captureSession(p, SESSION, { sources: sources(path) });
  expect(result.parsed).toMatchObject({ batch: undefined, done: true });
});

