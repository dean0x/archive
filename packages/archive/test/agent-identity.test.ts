import { createHash, createHmac } from 'node:crypto';
import { err, ok, parseAddedAgent, parseAgentKey, parseSessionId } from '@internal/contract';
import type { AddedAgent, AgentKey, SessionId } from '@internal/contract';
import { expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { ENCODED_DROP, eventHash, eventKey, promptDigest, sessionIdFor, stripEncoded } from '../src/agents/identity.js';
import type { EventRow } from '../src/agents/identity.js';

const codex: AgentKey = unwrap(parseAgentKey('codex'));
const opencode: AgentKey = unwrap(parseAgentKey('opencode'));
const claudeCode: AgentKey = unwrap(parseAgentKey('claude-code'));
const myAgent: AddedAgent = unwrap(parseAddedAgent('my-agent'));
const codexThread = '0199a213-81c0-7800-8aa1-bbab2a035a53';
const sessionId: SessionId = unwrap(parseSessionId('f1b86540-9621-8645-8409-8b4c57e2bc82'));
// The test key of the vectors: the 32 bytes 00, 01, 02, up to 1f.
const hmacKey = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
const row: EventRow = { sessionId, nativeId: 'item-7', part: 0, rowType: 'prompt', input: 'Use tabs.' };
const refused = err('BAD_INPUT');

const hashOf = (changes: Partial<EventRow> = {}): string => unwrap(eventHash(hmacKey, { ...row, ...changes }));
// The recipe, written out: each part has its byte count and a colon in front of it.
const byRecipe = (framed: string): string => `h:${createHmac('sha256', hmacKey).update(framed).digest('hex').slice(0, 32)}`;
const head = `16:archive-event-v136:${sessionId}6:item-7`;

it.each([
  ['reader', codex, codexThread, 'f1b86540-9621-8645-8409-8b4c57e2bc82'],
  ['add', myAgent, 'run-42', '8f93c210-88d8-8f6e-8abb-859f679e1a20'],
  ['reader', opencode, 'ses_abc123', '78cf4e74-0ce0-8eaf-a260-fa8726ae0027'],
] as const)('pins the session id of the way %s for %s', (way, agent, nativeId, expected) => {
  expect(sessionIdFor(way, agent, nativeId)).toEqual(ok(expected));
});

it('gives a reader and archive add different session ids for equal names', () => {
  expect(unwrap(sessionIdFor('reader', myAgent, 'run-42'))).not.toBe(unwrap(sessionIdFor('add', myAgent, 'run-42')));
});

it('gives different session ids to names that are equal without the byte counts', () => {
  const short = unwrap(parseAddedAgent('my'));
  expect(unwrap(sessionIdFor('add', short, '-agentrun'))).not.toBe(unwrap(sessionIdFor('add', myAgent, 'run')));
});

it('counts bytes and not characters in the parts of a session id', () => {
  const digest = createHash('sha256').update('18:archive-session-v13:add8:my-agent5:café').digest('hex');
  expect(unwrap(sessionIdFor('add', myAgent, 'café')).replaceAll('-', '').slice(0, 12)).toBe(digest.slice(0, 12));
});

it('keeps the native id of a Claude Code session, and refuses one that is no session id', () => {
  expect(sessionIdFor('reader', claudeCode, codexThread)).toEqual(ok(codexThread));
  expect(sessionIdFor('reader', claudeCode, 'run-42')).toEqual(refused);
});

it('refuses a session id for an empty native id', () => {
  expect(sessionIdFor('reader', codex, '')).toEqual(refused);
  expect(sessionIdFor('add', myAgent, '')).toEqual(refused);
});

it.each<[string, Partial<EventRow>, string]>([
  ['a prompt with a native id', {}, 'h:d11f0332f7dd16ba3739ec0478ce58da:0'],
  ['a prompt with no native id', { nativeId: '' }, 'h:25a86cdfde253fa199b1535f017e84d8:0'],
  ['a prompt with other text', { input: 'Use spaces.' }, 'h:1804337fb4497e35fdb232d3b4e5d278:0'],
  ['a tool call as an object', { nativeId: 'call_1', rowType: 'tool_call', input: { timeout: 5, command: 'ls src' } },
    'h:1bf6d069cfb44d1e8c97f1922a3f4d58:0'],
  ['a tool call as a JSON string', { nativeId: 'call_1', rowType: 'tool_call', input: '{"cmd": "ls src"}' },
    'h:cff7a04ae9b82e4c54d984c8ed8cb46d:0'],
  ['a result with part 1', { nativeId: 'call_1', part: 1, rowType: 'tool_result', input: 'index.ts' },
    'h:8a6781f71828a599560e86b51f359f84:0'],
])('pins the event key of %s', (_name, changes, expected) => {
  expect(eventKey(hashOf(changes), 0)).toEqual(ok(expected));
});

it('writes an object with sorted keys at each depth and no spaces, and keeps the order of a list', () => {
  const input = { b: { d: 1, c: [{ f: true, e: null }, 'x y'] }, a: 2.5 };
  expect(hashOf({ input })).toBe(hashOf({ input: '{"a":2.5,"b":{"c":[{"e":null,"f":true},"x y"],"d":1}}' }));
  expect(hashOf({ input: ['b', 'a'] })).toBe(hashOf({ input: '["b","a"]' }));
});

it('takes a string as it is, with no decode and no strip', () => {
  expect(hashOf({ input: '{"cmd": "ls src"}' })).not.toBe(hashOf({ input: { cmd: 'ls src' } }));
  expect(hashOf({ input: 'Use tabs.\n' })).not.toBe(hashOf());
  expect(hashOf({ input: ' Use tabs.' })).not.toBe(hashOf());
});

it('gives a key to an empty text', () => {
  expect(hashOf({ input: '' })).toBe(byRecipe(`${head}1:06:prompt0:`));
});

it('counts bytes and not characters in the parts of an event key', () => {
  expect(hashOf({ input: 'café' })).toBe(byRecipe(`${head}1:06:prompt5:café`));
});

it('gives different keys to rows that are equal without the byte counts', () => {
  expect(hashOf({ nativeId: 'item1', part: 0 })).not.toBe(hashOf({ nativeId: 'item', part: 10 }));
});

it('takes the row type of the form into the key', () => {
  expect(hashOf({ rowType: 'note' })).not.toBe(hashOf({ rowType: 'prompt' }));
  expect(hashOf({ rowType: 'answer' })).not.toBe(hashOf({ rowType: 'summary' }));
});

it('adds the piece number to the part for piece 2, 3 and 4 of one prompt', () => {
  expect(hashOf({ piece: 0 })).toBe(hashOf());
  for (const piece of [1, 2, 3]) expect(hashOf({ piece })).toBe(byRecipe(`${head}3:0.${piece}6:prompt9:Use tabs.`));
});

it.each<[string, Partial<EventRow>]>([
  ['a negative part', { part: -1 }],
  ['a part that is no integer', { part: 0.5 }],
  ['a fifth piece', { piece: 4 }],
  ['a negative piece', { piece: -1 }],
  ['no input', { input: undefined }],
  ['an input with no value in an object', { input: { command: undefined } }],
  ['a list with a hole', { input: new Array<unknown>(1) }],
  ['a function', { input: () => 'ls' }],
  ['a number that JSON can not hold', { input: { timeout: Number.NaN } }],
  ['a large integer of another type', { input: [1n] }],
  ['an object that is no plain object', { input: new Map([['command', 'ls']]) }],
])('refuses an event key for %s', (_name, changes) => {
  expect(eventHash(hmacKey, { ...row, ...changes })).toEqual(refused);
});

it('refuses an input that is deeper than the limit', () => {
  const nested = (depth: number): unknown => Array.from({ length: depth }).reduce<unknown>(inner => [inner], 'x');
  expect(eventHash(hmacKey, { ...row, input: nested(256) }).ok).toBe(true);
  expect(eventHash(hmacKey, { ...row, input: nested(257) })).toEqual(refused);
});

it('refuses a key of another length than 32 bytes', () => {
  for (const bytes of [0, 31, 33]) expect(eventHash(Buffer.alloc(bytes), row)).toEqual(refused);
});

it.each([
  'data:image/png;base64,iVBORw0KGgo=',
  'data:text/plain;charset=utf-8,invented%20text',
  'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;name=invented-report.docx;base64,UEsDBA==',
  'data:;base64,SW52ZW50ZWQ=',
])('replaces the data URL %s with a marker', url => {
  expect(stripEncoded(`see "${url}" here`)).toEqual({ text: `see "${ENCODED_DROP}" here`, count: 1 });
});

// Each start reads a bounded part of the text, so the time grows with the length and not with its square.
it.each<[string, string]>([
  ['parameters and no comma', 'data:a/b;a='],
  ['the base64 mark and no comma', 'data:a/b;base64'],
  ['the base64 mark with no type', 'data:;base64'],
  ['a type and no end', 'data:a/'],
  ['the letters of a type', 'data:aaaaaaaa'],
])('takes a short time for 1 MB of data URL starts with %s', (_name, start) => {
  const input = start.repeat(Math.ceil((1 << 20) / start.length));
  const from = performance.now();
  const stripped = stripEncoded(input);

  expect(performance.now() - from).toBeLessThan(10_000);
  expect(stripped.count === 0 && stripped.text === input).toBe(true);
}, 30_000);

it.each<[string, string]>([
  ['type', `data:${'a'.repeat(1 << 20)}`],
  ['subtype', `data:a/${'b'.repeat(1 << 20)}`],
  ['list of parameters', `data:a/b${';a=b'.repeat(1 << 18)}`],
])('takes a short time for a data URL start with a %s of 1 MB', (_name, input) => {
  const from = performance.now();
  stripEncoded(input);

  expect(performance.now() - from).toBeLessThan(10_000);
}, 30_000);

it('pins the digest of a prompt, which stays in the list of forgotten sessions', () => {
  expect(promptDigest(hmacKey, 'Invented prompt with ünicode.'))
    .toBe('0bbd6230fd7f43f7b8c48865927bbf32e0d56f3fb1b1d4207a2046b5d02ec6a3');
});

it('adds the occurrence to a hash, and refuses another form of hash or count', () => {
  const hash = hashOf();
  expect(eventKey(hash, 3)).toEqual(ok(`${hash}:3`));
  for (const occurrence of [-1, 0.5, Number.NaN, 2 ** 53]) expect(eventKey(hash, occurrence)).toEqual(refused);
  for (const other of ['', 'h:abc', `${hash}:0`, 'Use tabs.']) expect(eventKey(other, 0)).toEqual(refused);
});
