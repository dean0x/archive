import { describe, expect, it } from 'vitest';
import { parseCheckOutput, parseCuratorOutput } from '../src/core/curator-io.js';
import { ok } from '@internal/contract';
import { good, itemId, sessionId } from './fixtures/curation-store.js';
import { modelCases, packExtraction, packSecondLook } from './probe/model-cases.js';
import { checkVerdict, extractVerdict } from './probe/model-verdict.js';

const scanSecrets = () => ok({ hits: [] });

it('packs 16 complete cases but sends no labels or grading data', () => {
  expect(modelCases).toHaveLength(16);
  expect(new Set(modelCases.map(testCase => testCase.id)).size).toBe(16);
  expect(modelCases.filter(testCase => !testCase.id.startsWith('wish-'))).toHaveLength(12);
  for (const testCase of modelCases) {
    const batch = good(packExtraction(testCase));
    expect(testCase.sessions.every(session => session.length >= 4 && session.length <= 9)).toBe(true);
    expect(testCase.sessions.some(session => session.some(message => message.kind === 'assistant'))).toBe(true);
    expect(batch.citations).toHaveLength(testCase.sessions.flat().length);
    expect(batch.stdin.includes(testCase.id)).toBe(false);
    expect(Object.keys(JSON.parse(batch.stdin))).toEqual(['mode', 'items', 'events']);
  }
});

const locate = (id: string) => {
  const entry = modelCases.find(testCase => testCase.id === id);
  if (entry === undefined) throw new Error(`Missing case ${id}`);
  return good(packExtraction(entry));
};

const note = (type: string, citations: readonly string[], why = 'The user asked in both sessions.') => ({
  kind: 'add', citations, fields: { type, title: 'Report dates', line: 'Reports use year-month-day dates.',
    body: 'The format is year-month-day in reports.', why },
});

function judge(id: string, deltas: readonly object[], old = false) {
  const batch = locate(id);
  const parsed = good(parseCuratorOutput(JSON.stringify({ deltas }), { ...batch, scanSecrets }));
  return extractVerdict(id, parsed.deltas, old);
}

const dates = [1, 2].map(session => `${sessionId(session)}#3`);

describe('extraction verdict', () => {
  it('names the human proof check and rejects a fabricated sorting reason', () => {
    expect(judge('change-proof', [note('wish', dates)])).toEqual({ status: 'read', reason: 'Check that why adds no reason or effect.' });
    expect(judge('change-proof', [note('wish', dates, 'Sorting is easier.')])).toMatchObject({ status: 'fail' });
    expect(judge('change-proof', [note('wish', dates)], true)).toMatchObject({ status: 'fail' });
  });

  it('rejects a second note and a citation to unrelated talk', () => {
    expect(judge('change-proof', [note('wish', dates), note('lesson', dates)])).toMatchObject({ status: 'fail' });
    expect(judge('change-proof', [note('wish', [`${sessionId(1)}#1`, dates[1] ?? ''])])).toMatchObject({ status: 'fail' });
    expect(judge('change-proof', [note('wish', dates.slice(0, 1))])).toMatchObject({ status: 'fail' });
  });

  it('accepts no note for a one-off order and rejects reinforcement from a request', () => {
    expect(judge('change-scope', [])).toEqual({ status: 'pass' });
    expect(judge('change-again', [{ kind: 'reinforce', itemId: itemId('style-check'), citations: [`${sessionId(1)}#3`] }]))
      .toMatchObject({ status: 'fail' });
  });

  it('requires an offline wish or a replacement of the named item', () => {
    const cites = [`${sessionId(1)}#3`];
    const datesWish = note('wish', cites);
    const offlineWish = { ...datesWish, fields: {
      type: 'wish', title: 'Offline use', line: 'The product must always work offline.',
      body: 'The product works without an internet connection.', why: 'The user stated a permanent requirement.',
    } };
    expect(judge('wish-clear', [offlineWish])).toEqual({ status: 'pass' });
    expect(judge('wish-clear', [datesWish])).toMatchObject({ status: 'fail' });
    expect(judge('wish-clear', [{ ...offlineWish, fields: { ...offlineWish.fields, type: 'lesson' } }]))
      .toMatchObject({ status: 'fail' });
    const fields = { ...note('wish', []).fields, title: 'Account requirement', line: 'An account is necessary for use.' };
    const delta = { kind: 'supersede', itemId: itemId('no-account'), citations: [`${sessionId(1)}#3`], fields };
    expect(judge('wish-replaced', [delta])).toEqual({ status: 'pass' });
    expect(judge('wish-replaced', [{ ...delta, kind: 'patch', fields: { line: fields.line } }])).toMatchObject({ status: 'fail' });
  });
});

it('grades all 10 look verdicts, allows one miss, and refuses to keep the weak wish', () => {
  const batch = good(packSecondLook());
  expect(batch.sentItemIds.size).toBe(10);
  expect(Object.keys(JSON.parse(batch.stdin))).toEqual(['check', 'active', 'events']);
  const keep = (id: string) => ({ id: itemId(id), answer: 'keep' });
  const valid = ['local-files', 'simple-view', 'serial-import', 'day-bucket', 'dry-run'].map(keep);
  const repair = { id: itemId('short-name'), answer: 'repair', fields: { why: 'The user asked for short names.' } };
  const judgeLook = (answers: readonly object[]) => checkVerdict(good(parseCheckOutput(JSON.stringify({ answers }), { ...batch, scanSecrets })));
  expect(judgeLook([...valid, repair])).toEqual({ status: 'pass', correct: 10, total: 10, missed: [] });
  expect(judgeLook([...valid.slice(1), repair])).toMatchObject({ status: 'pass', correct: 9 });
  expect(judgeLook([...valid.slice(2), repair])).toMatchObject({ status: 'fail', correct: 8 });
  expect(judgeLook([...valid, repair, keep('tall-layout')])).toMatchObject({ status: 'fail', correct: 9 });
});
