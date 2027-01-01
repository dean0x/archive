import { CLI_COMMAND_NAME, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import type { ActiveNote } from './hook-files.js';
import { CONTEXT_FRAME, contextLabel } from './render.js';
import { parseItemId } from './schema.js';

const LIST_CAP = 8_000;
const FULL_CAP = 24_000;
const FULL_COUNT = 8;
const MAX_ARGS = 64;
const MAX_WORD_CHARS = 128;
const LEGACY_ID = /^(?:ADR|PF)-[0-9]{1,16}$/iu;
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Default_Ignorable_Code_Point}\u061c]/gu;

export const NO_NOTES = `${CONTEXT_FRAME}(none)\n`;
export const UNREADABLE_NOTES = `${CONTEXT_FRAME}(none: the notes could not be read - run ${CLI_COMMAND_NAME} doctor)\n`;

export interface Note {
  readonly id: string;
  readonly title: string;
  readonly scope: string;
  readonly text: string;
}

type Query = { readonly kind: 'list'; readonly words: readonly string[] } | { readonly kind: 'full'; readonly ids: readonly string[] };

export function parseNotesQuery(args: readonly string[]): Result<Query> {
  if (args.length > MAX_ARGS || args.some(arg => arg.length > MAX_WORD_CHARS)) return err('INPUT_TOO_LARGE');
  const [first, ...rest] = args;
  if (first === '--full') {
    const ids = rest.map(id => id.toLowerCase());
    if (ids.length === 0 || ids.some(id => !LEGACY_ID.test(id) && !parseItemId(id).ok)) return err('BAD_INPUT');
    return ok({ kind: 'full', ids: [...new Set(ids)] });
  }
  const terms = first === '--' ? rest : args;
  if (first !== '--' && terms.some(term => term.startsWith('-'))) return err('BAD_INPUT');
  const words = terms.flatMap(term => term.replace(CONTROLS, '').toLowerCase().split(/\s+/u).filter(Boolean));
  return words.length <= MAX_ARGS ? ok({ kind: 'list', words: [...new Set(words)] }) : err('INPUT_TOO_LARGE');
}

/** Keep the full block under each active heading, with line breaks but no controls. */
export function parseLedger(text: string): readonly Note[] {
  const clean = text.replace(CONTROLS, '');
  const headings = [...clean.matchAll(/^ {0,3}##(?:[ \t]+([^\n]*)|$)/gmu)];
  return headings.flatMap((heading, i) => {
    const entry = /^((?:ADR|PF)-[0-9]{1,16}): *(\S[^\n]*)$/u.exec(heading[1] ?? '');
    const id = entry?.[1];
    const title = entry?.[2]?.trim();
    if (id === undefined || title === undefined || heading.index === undefined) return [];
    const block = clean.slice(heading.index, headings[i + 1]?.index).replace(/\n+$/u, '');
    const scope = /^ *- \*\*(?:Scope|Area)\*\*: *([^\n]*)/mu.exec(block)?.[1]?.trim() ?? '';
    return [{ id, title, scope, text: block }];
  });
}

export function activeNote(item: ActiveNote): Note {
  return {
    id: item.id, title: item.title, scope: 'project',
    text: `## ${item.id}: ${item.title}\n\n${contextLabel(item.type)}: ${item.line}\n\n${item.body}\n\nWhy: ${item.why}`,
  };
}

function rank(note: Note, words: readonly string[]): readonly [total: number, title: number, scope: number] {
  const title = note.title.toLowerCase();
  const scope = note.scope.toLowerCase();
  const text = note.text.toLowerCase();
  const id = note.id.toLowerCase();
  let inTitle = 0;
  let inScope = 0;
  let inText = 0;
  for (const word of words) {
    if (title.includes(word) || id.includes(word)) inTitle += 1;
    else if (scope.includes(word)) inScope += 1;
    else if (text.includes(word)) inText += 1;
  }
  return [inTitle + inScope + inText, inTitle, inScope];
}

const frame = (lines: readonly string[]): string => `${CONTEXT_FRAME}${lines.join('\n')}\n`;

function characters(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function listNotes(notes: readonly Note[], words: readonly string[]): string {
  const hits = notes.map(note => ({ note, score: rank(note, words) }))
    .filter(({ score }) => words.length === 0 || score[0] > 0)
    .sort((a, b) => b.score[0] - a.score[0] || b.score[1] - a.score[1] || b.score[2] - a.score[2]);
  if (hits.length === 0) return NO_NOTES;
  const lines = hits.map(({ note }) => {
    const text = `${note.id}  ${note.title}  —  ${note.scope || 'project'}`;
    return { text, size: characters(text) + 1 };
  });
  const total = lines.reduce((sum, line) => sum + line.size, CONTEXT_FRAME.length);
  if (total <= LIST_CAP) return frame(lines.map(line => line.text));
  const footer = [`Total: ${lines.length} notes. Add words to narrow the search.`,
    `Use ${CLI_COMMAND_NAME} notes --full <id> to read an entry.`];
  let size = frame(footer).length;
  const shown: string[] = [];
  for (const line of lines) {
    if (size + line.size > LIST_CAP) continue;
    shown.push(line.text);
    size += line.size;
  }
  return frame([...shown, ...footer]);
}

function fullNotes(notes: readonly Note[], ids: readonly string[]): string {
  const byId = new Map<string, Note>();
  for (const note of notes) {
    const id = note.id.toLowerCase();
    if (!byId.has(id)) byId.set(id, note);
  }
  const shown: string[] = [];
  const omitted = new Set(ids);
  const footer = (): string => omitted.size > 0 ? `Not shown: ${[...omitted].map(id => byId.get(id)?.id ?? id).join(', ')}` : '';
  for (const id of ids) {
    if (shown.length >= FULL_COUNT) break;
    const note = byId.get(id);
    if (note === undefined || characters(note.text) > FULL_CAP) continue;
    omitted.delete(id);
    if (characters(frame([...shown, note.text, footer()].filter(Boolean))) <= FULL_CAP) shown.push(note.text);
    else omitted.add(id);
  }
  return frame([...(shown.length > 0 ? shown : ['(none)']), footer()].filter(Boolean));
}

export function renderNotes(notes: readonly Note[], query: Query): string {
  if (notes.length === 0) return NO_NOTES;
  return query.kind === 'list' ? listNotes(notes, query.words) : fullNotes(notes, query.ids);
}
