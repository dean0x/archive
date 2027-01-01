// History files of Aider with invented text, in the form of its writes. It loads no application code, so a child process
// can use it.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export const HISTORY_FILE = '.aider.chat.history.md';
export const AIDER_TIME = '2026-12-29 09:00:00';

/** The write at the start of Aider. The time is the local one, with no zone. */
export const aiderStart = (time: string = AIDER_TIME): string => `\n# aider chat started at ${time}\n\n`;

/** A notice, or a question with its answer. Of several lines only the first one has the mark. */
export const aiderNotice = (text: string): string => `> ${text}  \n`;

/** An error or a warning: each line has the mark. */
export const aiderError = (...lines: readonly string[]): string => lines.map(aiderNotice).join('');

/** The command line after the start line. */
export const aiderCommand = (args = '--model gpt-4o src/a.ts'): string => aiderNotice(`/opt/bin/aider ${args}`);

/** A prompt: each of its lines with the mark, and two spaces at its end. */
export const aiderPrompt = (text: string): string => `\n${text.split('\n').map(line => `#### ${line}  \n`).join('')}`;

/** An answer of the model, with an empty line before and after it. */
export const aiderAnswer = (text: string): string => `\n${text}\n\n`;

/** The notice that follows each answer. */
export const aiderTokens = (): string => aiderNotice('Tokens: 2.1k sent, 80 received.');

/** One session: the start, the command line, the version, then the parts. */
export const aiderSession = (parts: readonly string[], time: string = AIDER_TIME, args?: string): string =>
  [aiderStart(time), aiderCommand(args), aiderNotice('Aider v0.86.2'), ...parts].join('');

/** One prompt with its answer. */
export const aiderTurn = (said: string, replied: string): string =>
  `${aiderPrompt(said)}${aiderAnswer(replied)}${aiderTokens()}`;

/** Add the texts to the history file of a folder, as one start of Aider or more do. */
export function writeHistory(folder: string, ...texts: readonly string[]): string {
  const path = join(folder, HISTORY_FILE);
  appendFileSync(path, texts.join(''));
  return path;
}
