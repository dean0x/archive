import type { PromptMark } from '@internal/contract';

/**
 * The form of the history file of Aider, `.aider.chat.history.md`, and the blocks of one session of it. A session goes
 * from a start line to the next one. A prompt has the mark `####` on each of its lines. A notice of the program has the
 * mark `> ` on its first line. An answer has no mark. Aider writes many things with these forms that no person typed and
 * no model said: they are dropped here, and so is each block that can still grow.
 */

const START = /^# aider chat started at (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\r?$/u;
/** A longer line is no start line. */
const MAX_START_BYTES = 64;

/** The commands whose text is a wish to the model, each also cut short as far as no other command starts so. */
const ASKS = /^\/(?:as|ask|ar(?:c(?:h(?:i(?:t(?:e(?:c(?:t)?)?)?)?)?)?)?|cod|code|con(?:t(?:e(?:x(?:t)?)?)?)?)\s+(?=\S)/u;
const COMMAND = /^[/!]/u;
/** The texts that Aider writes with the mark of a prompt and that a model then answers. */
const FIXED: readonly string[] = Object.freeze(['Ok, please go ahead and make those changes.', "What's wrong? Fix"]);
const LINTER = '# Fix any errors below, if possible.';
const HELP_QUESTION = '# Question: ';
const HELP_PAGES = '# Relevant docs:';
/** The answer to a question about a group of files, which Aider writes with the mark of a prompt. */
const GROUP_ANSWER = /\(Y\)es\/\(N\)o.*\[[^\]]*\]: (?:all|skip)$/iu;
const MAX_GROUP_ANSWER_CHARS = 1_000;
const NO_TEXT = '<blank>';
/** A command line with a message from its arguments: no prompt of the session shows who wrote it. */
const SCRIPTED = /(?:^|\s)(?:--mes|--msg(?=[=\s]|$)|-[mf])/u;
/** A shorter typed text that stands in the answer before it stays. */
const COPY_CHARS = 200;

const KEPT = /^> (?:Applied edit to \S|Commit [0-9a-f]{7,40} )/u;
const COMMIT = /^> Commit [0-9a-f]{7,40} /u;
/** The report of the tokens and the cost is one notice of two lines. */
const TOKENS = /^> Tokens: .* sent, /u;
const COST = /^Cost: .* {2}$/u;
const VERSION = /^> Aider v([0-9A-Za-z.+-]{1,64})$/u;
/** A wish from a file that Aider watches has no prompt. Only this notice shows that an answer comes. */
const WATCHED_WISH = '> Processing your request...';
/** The start of the reasoning of a model in an answer. */
const REASONING = /^\s*<(thinking-content-[0-9a-f]{1,64}|think)>/u;
const END_TAG = /^<\/(?:thinking-content-[0-9a-f]{1,64}|think)>$/u;

export interface SessionRange {
  /** The time of the start line, local and with no zone. */
  readonly stamp: string;
  /** The bytes from the start line to the next one, or to the end of the file. */
  readonly from: number;
  readonly to: number;
  /** True if a later start line ended the session: no block of it grows. */
  readonly closed: boolean;
}

/**
 * The sessions of a history file. A start line has an empty line, or the start of the file, before it and an empty line
 * after it. The text before the first one is of no session.
 */
export function sessionRanges(bytes: Buffer): readonly SessionRange[] {
  const starts: { readonly stamp: string; readonly from: number }[] = [];
  let blank = true;
  let waits: { readonly stamp: string; readonly from: number } | undefined;
  for (let at = 0; at < bytes.length;) {
    const end = bytes.indexOf(10, at);
    // A line counts only with its line end.
    if (end < 0) break;
    const empty = end === at || (end === at + 1 && bytes[at] === 13);
    if (waits !== undefined && empty) starts.push(waits);
    const stamp = blank && end - at <= MAX_START_BYTES ? START.exec(bytes.toString('utf8', at, end))?.[1] : undefined;
    waits = stamp === undefined ? undefined : { stamp, from: at };
    blank = empty;
    at = end + 1;
  }
  return starts.map(({ stamp, from }, at) => {
    const next = starts[at + 1];
    return { stamp, from, to: next?.from ?? bytes.length, closed: next !== undefined };
  });
}

/**
 * The bytes of a session that name it: from its start line to the end of its first prompt block, or of the notice of a
 * wish from a watched file, whichever comes first. `undefined` while the session has neither, or while the prompt block
 * can still grow. It looks at the form of the lines only, never at the blocks of `readBlocks`: an id is stored, so a
 * later change of the parser must not move this end.
 */
export function sessionHead(bytes: Buffer, closed: boolean): Buffer | undefined {
  let blank = false;
  let prompt: number | undefined;
  for (let at = 0; at < bytes.length;) {
    const end = bytes.indexOf(10, at);
    if (end < 0) break;
    const line = bytes.toString('utf8', at, end).replace(/\r$/u, '');
    if (prompt !== undefined && !isPrompt(line)) return bytes.subarray(0, prompt);
    if (prompt !== undefined || (blank && isPrompt(line))) prompt = end + 1;
    else if (ends(line) && line.trimEnd() === WATCHED_WISH) return bytes.subarray(0, end + 1);
    blank = line === '';
    at = end + 1;
  }
  return closed && prompt !== undefined ? bytes.subarray(0, prompt) : undefined;
}

/**
 * One block of a session that is kept. `turn` counts the prompt blocks before it that a notice of the program stands
 * before, also the ones that are dropped. A prompt block with no notice between it and the answer before it is of the
 * turn of that answer: Aider writes no prompt so, and the text of a file can hold one.
 */
export type AiderItem = { readonly turn: number } & (
  | { readonly type: 'prompt'; readonly text: string; readonly mark: PromptMark }
  | { readonly type: 'answer' | 'note'; readonly text: string }
  | { readonly type: 'reasoning' }
);

export interface AiderBlocks {
  readonly items: readonly AiderItem[];
  readonly version: string | null;
  /** True if a block can still grow and is left out, so the items do not give each block of the session. */
  readonly pending: boolean;
}

interface State {
  readonly lines: readonly string[];
  readonly closed: boolean;
  readonly items: AiderItem[];
  turn: number;
  /** True if a notice of the program came after the last answer text and the last prompt block. */
  noticed: boolean;
  /** True where an answer can come. */
  answers: boolean;
  /** True after the first line of a notice of several lines, up to the line that ends with two spaces. */
  open: boolean;
  /** What the line before this one was. */
  last: 'text' | 'notice' | 'prompt' | 'other';
  /** The lines of the answer that is not given yet. */
  chunk: string[];
  /** Since the last prompt: the lines of the answer, and each line where an answer can come. */
  said: string[];
  region: string[];
  /** The text of the last prompt block. */
  block: string;
  prompted: boolean;
  scripted: boolean;
  version: string | null;
  pending: boolean;
}

const isPrompt = (line: string): boolean => line.startsWith('#### ') && line.endsWith('  ');
const isMarked = (line: string): boolean => line.startsWith('> ');
const ends = (line: string): boolean => line.endsWith('  ');
const squeezed = (text: string): string => text.replaceAll(/[\s\u0085]+/gu, '');

/** The lines with no empty one at either end, as one text. */
function trimmed(lines: readonly string[]): string {
  let from = 0;
  let to = lines.length;
  while (from < to && lines[from] === '') from += 1;
  while (to > from && lines[to - 1] === '') to -= 1;
  return lines.slice(from, to).join('\n');
}

/** A line that holds only the end tag of a reasoning: the reasoning ends with it. */
const isEndLine = (line: string): boolean => END_TAG.test(line.trim());

/**
 * Give the answer that has its end now. Some models write no start tag: all up to the last line with only an end tag is
 * their reasoning.
 */
function flush(state: State): void {
  const end = state.chunk.findLastIndex(isEndLine);
  const text = trimmed(state.chunk.slice(end + 1));
  state.chunk = [];
  if (end >= 0) state.items.push({ type: 'reasoning', turn: state.turn });
  if (text !== '') state.items.push({ type: 'answer', turn: state.turn, text });
}

function note(state: State, line: string): void {
  if (KEPT.test(line)) state.items.push({ type: 'note', turn: state.turn, text: line.slice(2).trimEnd() });
}

function say(state: State, line: string): void {
  state.chunk.push(line);
  state.said.push(line);
  state.noticed = false;
}

/** The second copy of the text of a command such as `/ask`, which Aider writes as a prompt of its own. */
function isAskCopy(before: string, text: string): boolean {
  const asked = ASKS.exec(before);
  return asked !== null && squeezed(before.slice(asked[0].length)) === squeezed(text);
}

/**
 * The text of a prompt block or of an answer after its reasoning, by the rule for the end of a reasoning. `undefined`: it
 * starts a reasoning and has no end tag.
 */
function pastReasoning(text: string): string | undefined {
  const lines = text.split('\n');
  const end = lines.findLastIndex(isEndLine);
  if (end >= 0) return trimmed(lines.slice(end + 1));
  const name = REASONING.exec(text)?.[1];
  if (name === undefined) return text;
  const tag = `</${name}>`;
  const at = text.lastIndexOf(tag);
  return at < 0 ? undefined : text.slice(at + tag.length).trim();
}

/**
 * In the architect mode the answer of one model comes again as the prompt of the next one, with its reasoning. Both are
 * compared after their reasoning, and as they are for an answer that is reasoning only.
 */
function isAnswerCopy({ said, region }: State, block: string): boolean {
  const own = said.join('\n');
  if (squeezed(block) !== '' && squeezed(block) === squeezed(own)) return true;
  const copy = squeezed(pastReasoning(block) ?? '');
  if (copy === '') return false;
  return copy === squeezed(pastReasoning(own) ?? '') ||
    (copy.length >= COPY_CHARS && squeezed(region.join('\n')).includes(copy));
}

const isProgramText = (text: string): boolean => FIXED.includes(text) || text.startsWith(LINTER) ||
  (text.startsWith(HELP_QUESTION) && text.includes(HELP_PAGES));

function takePromptBlock(state: State, text: string): void {
  // A line that Aider adds to a turn changes nothing of it.
  if (text === '' || text === NO_TEXT || (text.length <= MAX_GROUP_ANSWER_CHARS && GROUP_ANSWER.test(text))) return;
  if (state.noticed) state.turn += 1;
  state.noticed = false;
  const written = isProgramText(text) || isAskCopy(state.block, text) || isAnswerCopy(state, text);
  const command = !written && COMMAND.test(text);
  if (!written) {
    // A block that starts with a reasoning and is no copy was not typed: its reasoning is never stored.
    const reasoned = REASONING.test(text);
    const kept = reasoned ? pastReasoning(text) ?? '' : text;
    const mark = reasoned || state.scripted || (command && !ASKS.test(text)) ? 'no' : 'claimed';
    if (kept !== '') state.items.push({ type: 'prompt', turn: state.turn, text: kept, mark });
  }
  state.answers = !command;
  state.block = text;
  state.said = [];
  state.region = [];
  state.prompted = true;
}

/** The lines from `at` that have the mark of a prompt, after an empty line. */
function takePrompt(state: State, at: number): number {
  const { lines } = state;
  let end = at;
  while (end < lines.length && isPrompt(lines[end] as string)) end += 1;
  flush(state);
  // With no line after it, the next write can add a line to the prompt.
  if (end === lines.length && !state.closed) {
    state.pending = true;
    return end;
  }
  state.last = 'prompt';
  takePromptBlock(state, trimmed(lines.slice(at, end).map(line => line.slice('#### '.length, -2))));
  return end;
}

/**
 * A line with the mark of a prompt while the output of the program has no end line yet: it is a part of the output, and
 * no prompt. It ends with two spaces too, so it can be the last line of the output. Plain text directly after such a
 * line, or after the first such lines and empty ones, shows that the output goes on.
 */
function takeInOutput(state: State, at: number): number {
  const { lines } = state;
  let first = at;
  while (first < lines.length && isPrompt(lines[first] as string)) first += 1;
  let end = first;
  let again = false;
  while (end < lines.length && (lines[end] === '' || isPrompt(lines[end] as string))) {
    again ||= lines[end] !== '';
    end += 1;
  }
  const text = end < lines.length && !isMarked(lines[end] as string);
  if (text && (!again || lines[end - 1] !== '')) return end;
  state.open = false;
  state.last = 'notice';
  return first;
}

/** The lines after the first one of a commit message, up to the one that ends with two spaces. */
function pastMessage(state: State, at: number): number {
  let end = at + 1;
  while (end < state.lines.length && !ends(state.lines[end] as string)) end += 1;
  state.pending ||= end === state.lines.length && !state.closed;
  state.last = 'notice';
  return Math.min(end + 1, state.lines.length);
}

/** A line with the mark of a notice. */
function takeMarked(state: State, at: number): number {
  const line = state.lines[at] as string;
  // A notice has an empty line or another notice before it. Directly after text of an answer, it is a part of that.
  if (state.answers && state.last === 'text') {
    state.region.push(line);
    if (!ends(line)) say(state, line);
    return at + 1;
  }
  // Each other line with this mark is a notice, or the start of one.
  state.noticed = true;
  if (!ends(line) && TOKENS.test(line) && COST.test(state.lines[at + 1] ?? '')) {
    flush(state);
    state.last = 'notice';
    return at + 2;
  }
  if (ends(line)) {
    flush(state);
    if (!state.open) {
      note(state, line);
      state.answers ||= line.trimEnd() === WATCHED_WISH;
    }
    state.open = false;
    state.last = 'notice';
    return at + 1;
  }
  if (!state.open && COMMIT.test(line)) {
    flush(state);
    note(state, line);
    if (state.answers) return pastMessage(state, at);
  } else if (state.answers) {
    // Directly after a notice or a prompt, this is the output of the program, of more than one line. Such output can
    // hold the text of a file, and no line says where it ends: nothing after it is an answer.
    if (state.last === 'notice' || state.last === 'prompt') {
      flush(state);
      state.answers = false;
    } else {
      state.region.push(line);
      say(state, line);
      state.last = 'text';
      return at + 1;
    }
  }
  state.open = true;
  state.last = 'other';
  return at + 1;
}

interface Cut {
  /** The first line after the reasoning. */
  readonly next: number;
  /** The text after the end tag on its line. */
  readonly rest: string;
}

/**
 * Where the reasoning that starts in line `at` ends: before a prompt block, at the first line that holds only its end
 * tag, else at the last end tag. With none there, at the first one after the block, and a line with only the tag goes
 * first, as the reasoning can hold the marks of a prompt. With no end tag before the next start of a reasoning, it goes to the next prompt block. `undefined` while the
 * answer can still be written.
 */
function reasoningCut({ lines, closed }: State, at: number, name: string): Cut | undefined {
  const tag = `</${name}>`;
  let prompt: number | undefined;
  let found: Cut | undefined;
  let written = closed;
  for (let index = at; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const afterEmpty = index > at && lines[index - 1] === '';
    if (afterEmpty && REASONING.test(line)) {
      written = true;
      break;
    }
    if (afterEmpty && isPrompt(line)) {
      prompt ??= index;
      // The reasoning ended before the prompt, so a later end tag is of another answer.
      if (found !== undefined && found.next <= prompt) break;
    }
    if (line.trim() === tag) return { next: index + 1, rest: '' };
    const end = line.lastIndexOf(tag);
    if (end >= 0 && (prompt === undefined || found === undefined)) {
      found = { next: index + 1, rest: line.slice(end + tag.length) };
    }
    // Aider writes an answer before the notice that follows it.
    written ||= isMarked(line) && ends(line);
  }
  if (found !== undefined) return found;
  return written ? { next: prompt ?? lines.length, rest: '' } : undefined;
}

function takeReasoning(state: State, at: number, name: string): number {
  flush(state);
  const cut = reasoningCut(state, at, name);
  if (cut === undefined) {
    state.pending = true;
    return state.lines.length;
  }
  state.items.push({ type: 'reasoning', turn: state.turn });
  if (cut.rest.trim() !== '') {
    say(state, cut.rest);
    state.region.push(cut.rest);
  }
  state.last = 'text';
  return cut.next;
}

/** A line with no mark. */
function takeLine(state: State, at: number): number {
  const line = state.lines[at] as string;
  if (state.open && ends(line)) {
    state.open = false;
    state.last = 'notice';
    return at + 1;
  }
  if (line === '' || !state.answers) {
    // An empty line stays in an answer that has text.
    if (state.answers && state.chunk.length > 0) say(state, line);
    if (state.answers) state.region.push(line);
    state.last = 'other';
    return at + 1;
  }
  // Aider writes an answer after an empty line. The search for the end of a reasoning goes to the next such start.
  const opening = state.lines[at - 1] === '' ? REASONING.exec(line)?.[1] : undefined;
  if (opening !== undefined) return takeReasoning(state, at, opening);
  state.region.push(line);
  say(state, line);
  state.last = 'text';
  return at + 1;
}

function takeAt(state: State, at: number): number {
  const line = state.lines[at] as string;
  if (state.open && isPrompt(line)) return takeInOutput(state, at);
  if (isPrompt(line) && state.lines[at - 1] === '') return takePrompt(state, at);
  state.scripted ||= !state.prompted && SCRIPTED.test(line);
  if (!isMarked(line)) return takeLine(state, at);
  if (state.version === null && line.startsWith('> Aider v')) state.version = VERSION.exec(line.trimEnd())?.[1] ?? null;
  return takeMarked(state, at);
}

/**
 * The blocks of one session, from its start line. Only `\n` ends a line, and one `\r` before it goes. An answer and a
 * prompt count only when a later line ends them, or when a later start line closed the session.
 */
export function readBlocks(bytes: Buffer, closed: boolean): AiderBlocks {
  const parts = bytes.toString('utf8').split('\n');
  const cut = parts.pop() !== '';
  const state: State = {
    lines: parts.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line)), closed, items: [], turn: 0,
    noticed: false, answers: false, open: false, last: 'other', chunk: [], said: [], region: [], block: '', prompted: false,
    scripted: false, version: null, pending: cut && !closed,
  };
  // The first line is the start line.
  for (let at = 1; at < state.lines.length;) at = takeAt(state, at);
  if (closed) flush(state);
  else state.pending ||= state.open || trimmed(state.chunk) !== '';
  return { items: state.items, version: state.version, pending: state.pending };
}
