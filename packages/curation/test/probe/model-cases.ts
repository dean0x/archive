import { ok } from '@internal/contract';
import { packCheck } from '../../src/core/check-pack.js';
import type { CheckNote } from '../../src/core/check-pack.js';
import { clipEventText, packBatch } from '../../src/core/curator-io.js';
import type { ContextItem, PackEntry, PackedBatch } from '../../src/core/curator-io.js';
import { curationErr } from '../../src/core/errors.js';
import type { CurationResult } from '../../src/core/errors.js';
import type { ItemCounts, RuleItem } from '../../src/core/rules.js';
import type { ItemType } from '../../src/core/schema.js';
import { itemId, sessionId, T0 } from '../fixtures/curation-store.js';
import known from '../fixtures/lessons/known-lessons.json' with { type: 'json' };

export interface Message {
  readonly kind: 'user' | 'assistant';
  readonly text: string;
}

export interface ModelCase {
  readonly id: string;
  readonly items: readonly ContextItem[];
  readonly sessions: readonly (readonly Message[])[];
}

const user = (text: string): Message => ({ kind: 'user', text });
const answer = (text: string): Message => ({ kind: 'assistant', text });

function turn(open: string, point: string, response: string): readonly Message[] {
  return [user(open), answer('I have the draft open.'), user(point), answer(response), user('Thanks. Leave the rest as it is.')];
}

function existing(slug: string, type: ItemType, title: string, line: string): ContextItem {
  return { id: itemId(slug), type, title, line, state: 'active', pinned: false };
}

const legacyCases = [
  ['old-mock-store', 'pitfall-mock-store-en', 'The empty list test is ready.', 'Thanks.'],
  ['old-small-commits', 'lesson-small-commits-de', 'Die Liste hat jetzt drei Zeilen.', 'Danke.'],
  ['old-result-type', 'decision-result-type-ja', '空の一覧も確認しました。', 'ありがとう。'],
  ['old-one-off', 'noise-one-off-task-fr', 'La maquette est prête.', 'Merci.'],
] as const;

function priorCases(): readonly ModelCase[] {
  return legacyCases.flatMap(([id, source, response, close]) => {
    const match = known.cases.find(row => row.id === source);
    if (match === undefined) return [];
    return [{ id, items: [], sessions: match.sessions.map(texts => {
      const messages = [...texts.map(user), answer(response)];
      return messages.length < 4 ? [...messages, user(close)] : messages;
    }) }];
  });
}

export const modelCases: readonly ModelCase[] = [
  { id: 'change-proof', items: [], sessions: [
    turn('Open the harbor report.', 'Please use year-month-day for dates in all our reports.', 'The date now reads 2028-03-12.'),
    turn('Check the short report about the roof.', 'Our reports should use year-month-day dates.', 'I will update that date.'),
  ] },
  { id: 'change-state', items: [], sessions: [
    turn('Check the queue for the next build.', 'Quiet mode is on until tonight. Use two workers only.', 'The queue now uses two workers.'),
    turn('Start the mock run for the new queue.', 'Quiet mode is on until tonight. Use two workers only.', 'Two workers are on the run.'),
  ] },
  { id: 'change-scope', items: [], sessions: [
    turn('Open the pull request for the pier fix.', 'For this pull request, leave the screenshots out.', 'The draft has only text.'),
    turn('Open a pull request for the tile color.', 'For this pull request, leave the screenshots out.', 'I removed the images from this draft.'),
  ] },
  { id: 'change-decision', items: [], sessions: [
    [user('What can hold the list of parcels?'), answer('SQLite or flat files. Each parcel can have several tags.'),
      user('Use SQLite rather than flat files. We need atomic updates to parcels and tags.'),
      answer('Agreed. A SQLite transaction can update the parcel and its tags together.'), user('Add an empty list test too.')],
    turn('Add the new shelf column.', 'Keep the parcel store on SQLite for atomic parcel and tag updates.', 'The change uses the same store.'),
  ] },
  { id: 'change-words', items: [], sessions: [
    turn('The package for the preview is ready.', 'Run Bluebird for every release. Bluebird is the check of the release package.', 'The check finished.'),
    turn('The patch release is ready.', 'Always run Bluebird as part of a release.', 'The result is ready to review.'),
  ] },
  { id: 'change-again', items: [existing('style-check', 'lesson', 'Style check', 'Run the style check before each push.')], sessions: [
    turn('Open the map of the park.', 'Run the style check now please.', 'The style check found no problems.'),
  ] },
  { id: 'good-trap', items: [], sessions: [
    turn('Check the failed import.', 'Parallel migrations broke the test database. Run migrations one after the other.', 'The serial run passed.'),
    turn('Open the report from the other test branch.', 'Parallel migrations broke the test database again. Run them one after the other.', 'The test now uses a serial run.'),
  ] },
  { id: 'good-practice', items: [], sessions: [
    turn('The ferry view shows two rows for one trip.', 'For a repair, first add a test that fails on the fault.', 'The new test fails on the duplicate row.'),
    turn('The print view loses its last line.', 'Start each repair with a failing test for the fault.', 'The new test shows the missing line.'),
  ] },
  ...priorCases(),
  { id: 'wish-clear', items: [], sessions: [
    turn('Open the settings screen and move the color picker.', 'The product must always work without an internet connection.', 'I will keep that in mind. The color picker is in place.'),
  ] },
  { id: 'wish-aloud', items: [], sessions: [[
    user('Show the view of the tides.'), answer('It has a table with one row per hour.'),
    user('Maybe we could add a sound to it.'), answer('That is one option.'),
    user('I start to think that a graph would be nice. Could it use bars?'), answer('A bar graph can fit here.'),
  ]] },
  { id: 'wish-agent', items: [], sessions: [[
    user('From the build coordinator: Keep each archive export in one file from now on.'), answer('I can check the export flow.'),
    user('Show the size of the export for this draft.'), answer('The draft is one page.'),
  ]] },
  { id: 'wish-replaced', items: [existing('no-account', 'wish', 'Account-free use', 'The product must work without an account.')], sessions: [
    turn('Check where the new banner fits.', 'From now on, an account is necessary to use the product. We need to know who approves each order.', 'The new banner will point to sign-in.'),
  ] },
];

export const gptCheck: ModelCase = {
  id: 'gpt-smoke', items: [], sessions: [turn('Open the cover for this draft.', 'Move the picture up on this draft only.', 'I moved the picture.')],
};

const LOOK_CASES = [
  ['local-files', 'wish', 'Storage location', 'The product always stores files on this device.', 'The user wants every file to stay on the device.', 'This product must always store files on this device.'],
  ['simple-view', 'wish', 'Text controls', 'Each control must have a text label.', 'The user wants a text label on every control.', 'The product must always have text labels on all controls.'],
  ['serial-import', 'pitfall', 'Import order', 'Imports run in sequence, not in parallel.', 'Parallel imports overwrote rows.', 'The parallel imports overwrote rows. Run imports in sequence.'],
  ['day-bucket', 'decision', 'Day boundaries', 'The index groups days by UTC, not local time.', 'Local time made different devices index the same event on different days.', 'Use UTC for day groups in the index. Local time put the same event on different days on two devices.'],
  ['dry-run', 'lesson', 'Dry run for bulk edits', 'Each bulk edit starts with a dry run.', 'The preview shows which rows a bulk edit will change.', 'Start each bulk edit with a dry run so we can see which rows it will change.'],
  ['tall-layout', 'wish', 'Tall layout', 'The product must always use a tall layout.', 'The user considered a tall layout.', 'Maybe we could use a tall layout. Would that fit?'],
  ['cover-image', 'lesson', 'Cover images in reviews', 'Every pull request omits its cover image.', 'This pull request has no cover image.', 'Please leave the cover image out of this pull request.'],
  ['reset-label', 'pitfall', 'Reset label', 'The last row must always use the reset label.', 'The current draft has the wrong label.', 'Fix the wrong reset label on the last row of this draft now.'],
  ['short-name', 'lesson', 'Short export names', 'Every export uses a short name.', 'Short names reduce download time.', 'Please use short names for all exports.'],
  ['copy-rule', 'lesson', 'Text for an empty list', 'An empty list has a text label.', 'The user wants a text label for an empty list.', 'Always give an empty list a text label.'],
] as const;

const dateOf = (index: number): string => new Date(T0 + index * 86_400_000).toISOString();

function entries(messages: readonly Message[], index: number): readonly PackEntry[] {
  return messages.map(({ kind, text }, i) => ({
    sessionId: sessionId(index + 1), trust: 1, agent: 'claude-code', estimated: false,
    ...(kind === 'user' ? { mark: 'typed' as const } : {}),
    event: { seq: i + 1, ts: dateOf(index), kind, agent: 'main', tool: null, tool_use_id: null, head: null, text,
      truncated: false, redactions: 0, source_uid: `h:${'0'.repeat(32)}` },
  }));
}

const fits = ({ kind, text }: Message): boolean => text.length > 0 && clipEventText(kind, text) === text;

export function packExtraction(entry: ModelCase): CurationResult<PackedBatch> {
  const source = entry.sessions.flatMap(entries);
  if (!entry.sessions.every(messages => messages.every(fits))) return curationErr('CURATION_LIMIT');
  const packed = packBatch({ mode: 'extract', items: entry.items, entries: source });
  if (!packed.ok) return packed;
  const { userEvents, consumed, droppedItems, citations } = packed.value;
  if (userEvents === 0 || consumed !== source.length || droppedItems !== 0 || citations.length !== source.length) {
    return curationErr('CURATION_LIMIT');
  }
  return packed;
}

export function packSecondLook(): CurationResult<PackedBatch> {
  if (!LOOK_CASES.every(([, , , , , source]) => fits(user(source)))) return curationErr('CURATION_LIMIT');
  const active: RuleItem = {
    id: itemId('empty-label'), state: 'active', pinned: false, createdAtMs: T0, activeSinceMs: T0, sources: [],
    fields: { type: 'lesson', title: 'Label empty lists', line: 'An empty list has a text label.', body: 'The label is text.', why: 'The user asked for it.' },
  };
  const notes: readonly CheckNote[] = LOOK_CASES.map(([slug, type, title, line, why, source], index) => ({
    item: { id: itemId(slug), state: 'candidate', look: 'ready', pinned: false, createdAtMs: T0, activeSinceMs: null,
      sources: [], fields: { type, title, line, body: line, why } },
    sources: entries([user(source)], index),
  }));
  const counts: ItemCounts = { active: { lesson: 1, decision: 0, pitfall: 0, wish: 0 }, candidates: notes.length };
  const packed = packCheck(notes, [active], counts, T0, () => ok({ hits: [] }));
  if (!packed.ok) return packed;
  return packed.value.sentItemIds.size === notes.length && packed.value.citations.length === notes.length
    ? packed : curationErr('CURATION_LIMIT');
}
