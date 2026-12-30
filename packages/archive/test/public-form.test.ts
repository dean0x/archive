import { describe, expect, it } from 'vitest';
import {
  FORM_REASONS, MAX_ADD_LINES, MAX_ADD_LINE_BYTES, MAX_ADD_NAME_CHARS, parsePublicForm,
} from '../src/agents/public-form.js';
import type { FormRefusal, PublicSession } from '../src/agents/public-form.js';
import { ADD_MAX_INPUT_BYTES } from '@internal/contract';

const HEAD = { archive: 1, agent: 'my-agent', session: 'run-42', folder: '/work/shop' };
const AT = '2026-12-29T09:00:00Z';

const line = (value: unknown): string => JSON.stringify(value);
const text = (...lines: readonly unknown[]): Buffer =>
  Buffer.from(lines.map(each => `${typeof each === 'string' ? each : line(each)}\n`).join(''));
const say = (more: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'prompt', text: 'Use tabs.', ...more });
const called = (more: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ kind: 'tool_call', tool: 'shell', call: 'c1', input: { command: 'ls src' }, ...more });
const resulted = (more: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ kind: 'tool_result', call: 'c1', text: 'index.ts', ...more });

function parsed(bytes: Buffer): PublicSession {
  const result = parsePublicForm(bytes);
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`);
  return result.value;
}

function refused(bytes: Buffer): FormRefusal {
  const result = parsePublicForm(bytes);
  if (result.ok) throw new Error('not refused');
  return result.error;
}

const R = FORM_REASONS;
const at = (number: number, field: string | null, reason: string): FormRefusal =>
  ({ line: number, field, reason }) as FormRefusal;

describe('a send in the public form', () => {
  it('gives the session and one row for each line', () => {
    const session = parsed(text(
      HEAD, say({ id: 'm1', time: AT, typed: true }), called({ time: '2026-12-29T09:00:04.5Z' }), resulted(),
      { kind: 'answer', text: 'Done.', id: 'm2' }, { kind: 'summary', text: 'Tabs.' },
    ));

    expect(session).toMatchObject({ agent: 'my-agent', session: 'run-42', folder: '/work/shop', cut: null });
    expect(session.rows.map(row => [row.type, row.nativeId])).toEqual([
      ['prompt', 'm1'], ['tool_call', 'c1'], ['tool_result', 'c1'], ['answer', 'm2'], ['summary', null],
    ]);
    expect(session.rows[0]).toEqual({
      type: 'prompt', text: 'Use tabs.', mark: 'claimed', imported: false, nativeId: 'm1', part: 0,
      time: { at: AT, exact: true }, sub: null, replaces: null,
    });
    expect(session.rows[1]).toMatchObject({
      callId: 'c1', tool: 'shell', input: { command: 'ls src' }, use: { class: 'unknown' },
    });
    expect(session.rows[4]!.time).toBeNull();
    expect([...session.calls]).toEqual(['c1']);
  });

  it.each([[undefined], [false], [true]])('gives a prompt with typed %s the mark claimed', typed => {
    const session = parsed(text(HEAD, say(typed === undefined ? {} : { typed })));

    expect(session.rows[0]).toMatchObject({ mark: 'claimed' });
  });

  it('takes a text of any characters, also an empty one', () => {
    expect(parsed(text(HEAD, say({ text: 'tab\tand\u0000 and ⟨𝄞⟩' }), resulted({ text: '' }))).rows).toHaveLength(2);
  });

  it('takes lines that end with a carriage return and a line feed', () => {
    const bytes = Buffer.from(`${line(HEAD)}\r\n${line(say())}\r\n`);

    expect(parsed(bytes).rows).toHaveLength(1);
  });
});

describe('a refusal', () => {
  it.each<[string, Buffer, FormRefusal]>([
    ['an empty input', Buffer.alloc(0), at(1, null, R.noLines)],
    ['only the session line', text(HEAD), at(1, null, R.noLines)],
    ['an empty line', text(HEAD, say(), '', say({ text: 'b' })), at(3, null, R.empty)],
    ['an empty last line', text(HEAD, say(), ''), at(3, null, R.empty)],
    ['a line that is not JSON', text(HEAD, '{"kind":', say()), at(2, null, R.json)],
    ['a cut first line', Buffer.from('{"archive":1,'), at(1, null, R.json)],
    ['a list', text(HEAD, '[1]'), at(2, null, R.object)],
    ['a byte order mark', Buffer.from(`\uFEFF${line(HEAD)}\n${line(say())}\n`), at(1, null, R.json)],
    ['another version', text({ ...HEAD, archive: 2 }, say()), at(1, 'archive', R.version)],
    ['a version as text', text({ ...HEAD, archive: '1' }, say()), at(1, 'archive', R.version)],
    ['no agent', text({ archive: 1, session: 's', folder: '/work' }, say()), at(1, 'agent', R.missing)],
    ['a built-in agent', text({ ...HEAD, agent: 'codex' }, say()), at(1, 'agent', R.builtIn)],
    ['a reserved agent', text({ ...HEAD, agent: 'cursor' }, say()), at(1, 'agent', R.builtIn)],
    ['an agent with a capital', text({ ...HEAD, agent: 'My-agent' }, say()), at(1, 'agent', R.agentName)],
    ['no session', text({ archive: 1, agent: 'my-agent', folder: '/work' }, say()), at(1, 'session', R.missing)],
    ['an empty session', text({ ...HEAD, session: '' }, say()), at(1, 'session', R.name)],
    ['no folder', text({ archive: 1, agent: 'my-agent', session: 's' }, say()), at(1, 'folder', R.missing)],
    ['a folder that is a number', text({ ...HEAD, folder: 7 }, say()), at(1, 'folder', R.folder)],
    ['a kind on the session line', text({ ...HEAD, kind: 'prompt' }, say()), at(1, 'kind', R.notHere)],
    ['a line with no kind', text(HEAD, { text: 'a' }), at(2, 'kind', R.missing)],
    ['a note', text(HEAD, say({ kind: 'note' })), at(2, 'kind', R.kind)],
    ['a session field on a line', text(HEAD, say({ folder: '/work' })), at(2, 'folder', R.notHere)],
    ['a prompt with no text', text(HEAD, { kind: 'prompt' }), at(2, 'text', R.missing)],
    ['a text that is a list', text(HEAD, say({ text: ['a'] })), at(2, 'text', R.text)],
    ['a tool on a prompt', text(HEAD, say({ tool: 'shell' })), at(2, 'tool', R.notHere)],
    ['a call on an answer', text(HEAD, { kind: 'answer', text: 'a', call: 'c' }), at(2, 'call', R.notHere)],
    ['typed on an answer', text(HEAD, { kind: 'answer', text: 'a', typed: false }), at(2, 'typed', R.notHere)],
    ['typed as text', text(HEAD, say({ typed: 'true' })), at(2, 'typed', R.typed)],
    ['a tool call with a text', text(HEAD, called({ text: 'a' })), at(2, 'text', R.notHere)],
    ['a tool call with no tool', text(HEAD, { kind: 'tool_call', call: 'c', input: 1 }), at(2, 'tool', R.missing)],
    ['a tool call with no call', text(HEAD, { kind: 'tool_call', tool: 't', input: 1 }), at(2, 'call', R.missing)],
    ['a tool call with no input', text(HEAD, { kind: 'tool_call', tool: 't', call: 'c' }), at(2, 'input', R.missing)],
    ['a tool result with no call', text(HEAD, { kind: 'tool_result', text: 'a' }), at(2, 'call', R.missing)],
    ['a tool result with no text', text(HEAD, { kind: 'tool_result', call: 'c' }), at(2, 'text', R.missing)],
    ['a tool on a result', text(HEAD, resulted({ tool: 'shell' })), at(2, 'tool', R.notHere)],
    ['an input with a number that is no number',
      text(HEAD, '{"kind":"tool_call","tool":"t","call":"c","input":[1e999]}'), at(2, 'input', R.input)],
    ['an input that nests too deep',
      text(HEAD, `{"kind":"tool_call","tool":"t","call":"c","input":${'['.repeat(400)}${']'.repeat(400)}}`),
      at(2, 'input', R.input)],
    ['a lone surrogate in a text', text(HEAD, '{"kind":"prompt","text":"a\\ud800"}'), at(2, 'text', R.surrogate)],
    ['a lone surrogate in an input value',
      text(HEAD, '{"kind":"tool_call","tool":"t","call":"c","input":{"a":["\\udc00"]}}'), at(2, 'input', R.surrogate)],
    ['a lone surrogate in an input key',
      text(HEAD, '{"kind":"tool_call","tool":"t","call":"c","input":{"\\udc00":1}}'), at(2, 'input', R.surrogate)],
    ['a lone surrogate in a folder',
      text('{"archive":1,"agent":"my-agent","session":"s","folder":"/w\\ud800"}', say()), at(1, 'folder', R.surrogate)],
  ])('names the line and the field for %s', (_name, bytes, refusal) => {
    expect(refused(bytes)).toEqual(refusal);
  });

  it.each([
    ['a control', 'a\u0007'], ['a tab', 'a\tb'], ['a format character', 'a\u200b'], ['a line separator', 'a\u2028'],
    ['a paragraph separator', 'a\u2029'], ['a lone surrogate', 'a\ud800'],
  ])('refuses %s in the session, an id, a call and a tool', (_name, value) => {
    expect(refused(text({ ...HEAD, session: value }, say()))).toEqual(at(1, 'session', R.name));
    expect(refused(text(HEAD, say({ id: value })))).toEqual(at(2, 'id', R.name));
    expect(refused(text(HEAD, called({ call: value })))).toEqual(at(2, 'call', R.name));
    expect(refused(text(HEAD, called({ tool: value })))).toEqual(at(2, 'tool', R.name));
  });

  it.each([
    ['no zone', '2026-12-29T09:00:00'], ['an offset', '2026-12-29T09:00:00+00:00'], ['a day alone', '2026-12-29'],
    ['a day that does not exist', '2026-02-30T09:00:00Z'], ['hour 24', '2026-12-29T24:00:00Z'],
    ['second 60', '2026-12-29T09:00:60Z'], ['a time before 1970', '1969-12-31T23:59:59Z'], ['a number', 1_000],
    ['a small z', '2026-12-29T09:00:00z'],
  ])('refuses a time with %s', (_name, time) => {
    expect(refused(text(HEAD, say({ time })))).toEqual(at(2, 'time', R.time));
  });

  it.each(['extra', '__proto__', 'constructor', 'toString'])('refuses the field %s and does not name it', name => {
    const head = `{"archive":1,"agent":"my-agent","session":"s","folder":"/work",${line(name)}:1}`;
    const row = `{"kind":"prompt","text":"a",${line(name)}:1}`;

    expect(refused(text(head, say()))).toEqual(at(1, null, R.unknownField));
    expect(refused(text(HEAD, row))).toEqual(at(2, null, R.unknownField));
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ['the same id and kind', say({ id: 'm1' }), say({ id: 'm1', text: 'Other.' }), 'id'],
    ['the same line two times', say({ id: 'm1' }), say({ id: 'm1' }), 'id'],
    ['two calls with one call id', called(), called({ input: 2 }), 'call'],
    ['two results of one call', resulted(), resulted(), 'call'],
    ['an id that is the call of another line', called(), called({ call: 'c2', id: 'c1' }), 'id'],
  ])('refuses %s', (_name, first, second, field) => {
    expect(refused(text(HEAD, first, second))).toEqual(at(3, field, R.repeated));
  });

  it('takes one id on two kinds, and equal lines with no id', () => {
    const session = parsed(text(HEAD, say({ id: 'x' }), { kind: 'answer', text: 'a', id: 'x' }, called(), resulted(), say(), say()));

    expect(session.rows).toHaveLength(6);
  });

  it('never holds a value or an unknown name of the input', () => {
    const mark = 'MARKERWORD';
    const bad = [
      { ...HEAD, agent: mark }, { ...HEAD, session: `${mark}\u0007` }, { ...HEAD, [mark]: mark },
    ].map(head => text(head, say({ text: mark })));
    const rows = [
      say({ text: mark, [mark]: mark }), say({ text: mark, time: mark }), say({ text: mark, kind: mark }),
      say({ text: mark, typed: mark }), say({ text: mark, id: `${mark}\u0007` }), called({ input: mark, text: mark }),
      `{"kind":"prompt","text":"${mark}"`, `[${line(mark)}]`,
    ].map(row => text({ ...HEAD, session: mark }, row, say({ text: mark })));

    for (const bytes of [...bad, ...rows]) expect(JSON.stringify(refused(bytes))).not.toContain(mark);
  });
});

describe('a last line with no line feed', () => {
  const whole = `${line(HEAD)}\n${line(say())}\n`;

  it('is left out and named if it does not parse', () => {
    const session = parsed(Buffer.from(`${whole}{"kind":"answer","text":"hal`));

    expect([session.rows.length, session.cut]).toEqual([1, 3]);
  });

  it('can end in the middle of a character', () => {
    const cut = Buffer.concat([Buffer.from(`${whole}{"kind":"answer","text":"`), Buffer.from('€').subarray(0, 2)]);

    expect(parsed(cut).cut).toBe(3);
  });

  it('is a normal line if it parses', () => {
    const session = parsed(Buffer.from(`${whole}${line(say({ text: 'last' }))}`));

    expect([session.rows.length, session.cut]).toEqual([2, null]);
  });

  it('is refused if it parses and breaks a rule', () => {
    expect(refused(Buffer.from(`${whole}{"kind":"prompt"}`))).toEqual(at(3, 'text', R.missing));
  });

  it('is refused if it was the only line after the session', () => {
    expect(refused(Buffer.from(`${line(HEAD)}\n{"kind":`))).toEqual(at(1, null, R.noLines));
  });

  it.each([
    ['in a whole line', Buffer.concat([Buffer.from(`${line(HEAD)}\n"`), Buffer.from([0xff, 0x22, 0x0a])]), 2],
    ['before the end of a cut line', Buffer.concat([Buffer.from(whole), Buffer.from([0x22, 0xff, 0x22])]), 3],
    ['in a cut first line', Buffer.from([0x7b, 0xe2, 0x82]), 1],
  ])('gives no pass to bytes that are not UTF-8 %s', (_name, bytes, number) => {
    expect(refused(bytes)).toEqual(at(number, null, R.utf8));
  });
});

describe('the limits', () => {
  it('has the limits of the form', () => {
    expect([ADD_MAX_INPUT_BYTES, MAX_ADD_LINES, MAX_ADD_LINE_BYTES, MAX_ADD_NAME_CHARS])
      .toEqual([16 * 1024 * 1024, 5_000, 256 * 1024, 200]);
  });

  /** A prompt line of exactly `bytes` bytes. */
  const sized = (bytes: number): string => line(say({ text: 'x'.repeat(bytes - line(say({ text: '' })).length) }));

  it('takes a line of 256 KiB and refuses one byte more', () => {
    expect(parsed(text(HEAD, sized(MAX_ADD_LINE_BYTES))).rows).toHaveLength(1);
    expect(refused(text(HEAD, sized(MAX_ADD_LINE_BYTES + 1)))).toEqual(at(2, null, R.longLine));
  });

  it('takes 5,000 lines with the session line and refuses one more', () => {
    const rows = (count: number) => Array.from({ length: count }, () => say());

    expect(parsed(text(HEAD, ...rows(MAX_ADD_LINES - 1))).rows.length).toBe(MAX_ADD_LINES - 1);
    expect(refused(text(HEAD, ...rows(MAX_ADD_LINES)))).toEqual(at(MAX_ADD_LINES + 1, null, R.lines));
  });

  it('takes 16 MiB and refuses one byte more', () => {
    const lines = Math.ceil(ADD_MAX_INPUT_BYTES / MAX_ADD_LINE_BYTES) + 1;
    const head = `${line(HEAD)}\n`;
    const each = Math.floor((ADD_MAX_INPUT_BYTES - head.length) / lines) - 1;
    const rest = ADD_MAX_INPUT_BYTES - head.length - (lines - 1) * (each + 1) - 1;
    const exact = Buffer.from(`${head}${`${sized(each)}\n`.repeat(lines - 1)}${sized(rest)}\n`);

    expect(exact.length).toBe(ADD_MAX_INPUT_BYTES);
    expect(parsed(exact).rows.length).toBe(lines);
    expect(refused(Buffer.concat([exact, Buffer.from('x')]))).toEqual(at(lines + 2, null, R.size));
  });

  it('takes a name of 200 characters and refuses one more', () => {
    const name = (count: number) => 'n'.repeat(count);
    const send = (count: number) => text(
      { ...HEAD, session: name(count) }, called({ call: name(count), tool: name(count), id: name(count) }),
    );

    expect(parsed(send(MAX_ADD_NAME_CHARS)).rows).toHaveLength(1);
    expect(refused(send(MAX_ADD_NAME_CHARS + 1))).toEqual(at(1, 'session', R.name));
    expect(refused(text(HEAD, say({ id: name(MAX_ADD_NAME_CHARS + 1) })))).toEqual(at(2, 'id', R.name));
    expect(refused(text(HEAD, called({ call: name(MAX_ADD_NAME_CHARS + 1) })))).toEqual(at(2, 'call', R.name));
    expect(refused(text(HEAD, called({ tool: name(MAX_ADD_NAME_CHARS + 1) })))).toEqual(at(2, 'tool', R.name));
  });
});
