import { join } from 'node:path';
import { err, ok, parseFeedbackEvent, parseFeedbackInput } from '@internal/contract';
import type { FeedbackEvent, FeedbackInput, ProjectRef, Result } from '@internal/contract';
import { CAPTURE_HOLD_MS } from '../deadline.js';
import type { Deadline } from '../deadline.js';
import { appendPrivate, truncateToLastNewline } from '../fsx.js';
import { guardPath } from '../guards.js';
import { REDACTION_DROP, createRedactionRunner } from '../redact/runner.js';
import type { RedactionRunner } from '../redact/runner.js';
import { scanJsonl } from './jsonl.js';
import { FEEDBACK_PATH } from './paths.js';
import { readState, writeState } from './state.js';

const NOTE_CAP = 500;
const WAIT_MS = 2_000;

function timeLeft(deadline: Deadline): Result<void> {
  const expired = deadline.expired();
  if (!expired.ok) return expired;
  return expired.value ? err('LOCK_BUSY') : ok(undefined);
}

async function redactNote(note: string, makeRunner: () => RedactionRunner): Promise<string> {
  try {
    const runner = makeRunner();
    try {
      const redacted = await runner.redact(note, NOTE_CAP);
      return redacted.ok ? redacted.value.text : REDACTION_DROP.text;
    } finally {
      runner.close();
    }
  } catch {
    return REDACTION_DROP.text;
  }
}

function nextId(p: ProjectRef, deadline: Deadline): Result<string> {
  let n = 1;
  const scan = scanJsonl(p, FEEDBACK_PATH, parseFeedbackEvent, event => {
    const time = timeLeft(deadline);
    if (!time.ok) return time;
    if (event.id !== `fb-${n}`) return err('IO_ERROR');
    n += 1;
    return ok(true);
  });
  if (!scan.ok && scan.error.code !== 'NOT_FOUND') return scan;
  return ok(`fb-${n}`);
}

function appendUnderLock(p: ProjectRef, input: FeedbackInput, deadline: Deadline): Result<{ id: string }> {
  const guard = guardPath(p, FEEDBACK_PATH, 'write');
  if (!guard.ok) return guard;
  const state = readState(p);
  if (!state.ok) return state;
  const gen_feedback = state.value.gen_feedback + 1;
  if (!Number.isSafeInteger(gen_feedback)) return err('IO_ERROR');
  const id = nextId(p, deadline);
  if (!id.ok) return id;
  const time = timeLeft(deadline);
  if (!time.ok) return time;
  // Tail repair changes the file too. Raise the generation before either change.
  const raised = writeState(p, { ...state.value, gen_feedback });
  if (!raised.ok) return raised;
  const repairedAt = timeLeft(deadline);
  if (!repairedAt.ok) return repairedAt;
  const path = join(p.root, FEEDBACK_PATH);
  const repaired = truncateToLastNewline(path);
  if (!repaired.ok) return repaired;
  const appendedAt = timeLeft(deadline);
  if (!appendedAt.ok) return appendedAt;
  const event: FeedbackEvent = { ...input, id: id.value, ts: new Date().toISOString() };
  const appended = appendPrivate(path, `${JSON.stringify(event)}\n`);
  return appended.ok ? ok({ id: event.id }) : appended;
}

/** Use one runner per call. The factory stays internal to the archive. */
export function createFeedbackWriter(makeRunner: () => RedactionRunner) {
  return async (p: ProjectRef, e: FeedbackInput): Promise<Result<{ id: string }>> => {
    const input = parseFeedbackInput(e);
    if (!input.ok) return input;
    const note = await redactNote(input.value.note, makeRunner);
    // The read entry points do not load SQLite.
    try {
      const { withLock } = await import('../lock.js');
      return withLock(p, WAIT_MS, CAPTURE_HOLD_MS, deadline => appendUnderLock(p, { ...input.value, note }, deadline));
    } catch {
      return err('INTERNAL');
    }
  };
}

export const appendFeedback = createFeedbackWriter(createRedactionRunner);
