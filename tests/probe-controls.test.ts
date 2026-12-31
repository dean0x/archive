import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { messagesWith, ofCall, silentWays, someFileHolds } from './helpers/probe-controls.js';

const VALUE = 'invented-value';

describe('what the raw rows hold for one call', () => {
  // A call and its result in the shapes of the programs. Only the result holds the value.
  const call = (id: string) => ({ id, name: 'invented_tool', args: {} });
  it.each([
    ['an event with `toolCallId`', [{ event: { type: 'tool.result', toolCallId: 'c1', result: { output: VALUE } } }]],
    ['a message with `toolCallId`', [{ type: 'message', message: { role: 'toolResult', toolCallId: 'c1', content: [VALUE] } }]],
    ['a response with `id`', [{ message: { parts: [{ functionResponse: { id: 'c1', response: { output: VALUE } } }] } }]],
    ['a record with `callId`', [{ toolCallResult: { callId: 'c1', resultDisplay: VALUE } }]],
    ['a call that holds its result', [{ toolCalls: [{ id: 'c1', result: [VALUE] }] }]],
  ])('finds the result in %s, and gives none to another call', (_name, rows) => {
    const all = [{ toolCalls: [call('c1'), call('c2')] }, ...rows];
    expect([ofCall(all, 'c1').includes(VALUE), ofCall(all, 'c2').includes(VALUE)]).toEqual([true, false]);
  });
});

describe('the messages that hold a prompt', () => {
  const PROMPT = 'Invented prompt.';
  it.each([
    ['`content`', { type: 'message', message: { role: 'user', content: [{ text: VALUE }, { text: PROMPT }] } }],
    ['`parts`', { type: 'user', message: { role: 'user', parts: [{ text: PROMPT }, { text: VALUE }] } }],
    ['a list of messages', { $set: { messages: [{ id: 'm1', content: [{ text: PROMPT }, { text: VALUE }] }] } }],
  ])('gives the whole message with %s', (_name, row) => {
    expect(messagesWith([row], PROMPT)).toContain(VALUE);
  });

  it('gives no other message, so that one way can not stand for another', () => {
    const rows = [
      { message: { content: [{ text: PROMPT }] } },
      { message: { content: [{ text: 'Another prompt.' }, { text: VALUE }] } },
      { message: { toolCallId: 'c1', content: VALUE } },
    ];
    expect(messagesWith(rows, PROMPT)).not.toContain(VALUE);
  });
});

describe('the ways by which a program did not write a value', () => {
  it('names each way whose raw text does not hold its value', () => {
    expect(silentWays({ read: [`a ${VALUE} b`, VALUE], grep: ['another text', VALUE], attached: ['', VALUE] }))
      .toEqual(['grep', 'attached']);
  });
});

describe('a text in the files below a folder', () => {
  let folder = '';
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'archive-holds-'));
    mkdirSync(join(folder, '.invented', 'deep'), { recursive: true });
    writeFileSync(join(folder, '.invented', 'deep', '.env'), `TOKEN=${VALUE}\n`);
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it('is found in each file, also a hidden one, and is not found if no file has it', () => {
    expect([someFileHolds(folder, VALUE), someFileHolds(folder, 'another-value')]).toEqual([true, false]);
  });
});
