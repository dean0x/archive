import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RedactionRunner } from '../../packages/archive/src/redact/runner.js';
import { redactText } from '../../packages/archive/src/redact/engine.js';

/** Synthetic transcripts only. No test reads or writes a real Claude Code folder. */

type Fields = Readonly<Record<string, unknown>>;

/** A valid lowercase UUID for the entry number n. */
export const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

/** A UTC time that grows with n. */
export const time = (n: number): string =>
  `2026-12-14T${String(Math.floor(n / 3600) % 24).padStart(2, '0')}:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:` +
  `${String(n % 60).padStart(2, '0')}.000Z`;

export const toolUse = (id: string, name: string, input: unknown): Fields => ({ type: 'tool_use', id, name, input });
export const text = (value: string): Fields => ({ type: 'text', text: value });
export const thinking = (value: string): Fields => ({ type: 'thinking', thinking: value });

function entry(type: 'user' | 'assistant', n: number, content: unknown, extra: Fields, cwd: string): Fields {
  return {
    type, uuid: uuid(n), parentUuid: n > 1 ? uuid(n - 1) : null, timestamp: time(n), cwd, gitBranch: 'main',
    version: '2.0.14', message: { role: type, content }, ...extra,
  };
}

export const userEntry = (n: number, content: string | readonly Fields[], extra: Fields = {}, cwd = '/work/project'): Fields =>
  entry('user', n, content, { origin: { kind: 'human' }, ...extra }, cwd);

export const assistantEntry = (n: number, content: readonly Fields[], extra: Fields = {}, cwd = '/work/project'): Fields =>
  entry('assistant', n, content, extra, cwd);

/** The user entry that carries the result of a tool use. */
export const resultEntry = (n: number, toolUseId: string, content: unknown, cwd = '/work/project'): Fields =>
  entry('user', n, [{ type: 'tool_result', tool_use_id: toolUseId, content }], {}, cwd);

/** A summary entry has no uuid, so its key is the hash of its line. */
export const summaryEntry = (summary: string): Fields => ({ type: 'summary', summary, leafUuid: uuid(0) });

/** Lines of JSON, each ended by a newline. A string entry is written as it is: a test uses it for a broken line. */
export function jsonl(entries: readonly (Fields | string)[]): string {
  return entries.map(item => `${typeof item === 'string' ? item : JSON.stringify(item)}\n`).join('');
}

/** A folder under the isolated test HOME. */
export function sourceFolder(): string {
  return mkdtempSync(join(homedir(), 'source-'));
}

export function writeSourceFile(folder: string, name: string, content: string): string {
  const path = join(folder, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, { mode: 0o644 });
  return path;
}

export function appendSourceFile(path: string, content: string): void {
  appendFileSync(path, content);
}

/** The redaction runner without a worker thread: the same engine, called in this thread. */
export const inProcessRunner: RedactionRunner = {
  redact: (value, cap) => Promise.resolve(redactText(value, cap)),
  close: () => undefined,
};
