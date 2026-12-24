import type { BigIntStats } from 'node:fs';
import { NAMES, err, ok, parseFeedbackEvent, parseFeedbackInput } from '@internal/contract';
import type { FeedbackEvent, FeedbackInput, ProjectRef, Result } from '@internal/contract';
import { readConsent } from '../capture/consent.js';
import { CAPTURE_HOLD_MS } from '../deadline.js';
import type { Deadline } from '../deadline.js';
import { appendPrivate, inspectPrivate, sameFile, truncateToLastNewline } from '../fsx.js';
import { checkWriterFiles, guardPath, storePath } from '../guards.js';
import { recheckProject } from '../project.js';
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

const MAX_LOCKED_SCAN = 1024n * 1024n;
type Sample = { readonly stat: BigIntStats; readonly count: number };

function countEvents(p: ProjectRef, deadline?: Deadline): Result<number> {
  let count = 0;
  const scan = scanJsonl(p, FEEDBACK_PATH, parseFeedbackEvent, event => {
    if (deadline !== undefined) {
      const time = timeLeft(deadline);
      if (!time.ok) return time;
    }
    count += 1;
    return event.id === `fb-${count}` ? ok(true) : err('IO_ERROR');
  });
  if (!scan.ok) return scan.error.code === 'NOT_FOUND' ? err('LOCK_BUSY') : scan;
  return ok(count);
}

/** Validate large logs before the wait. Do not let a long scan exhaust every lock hold. */
function sampleLog(p: ProjectRef): Result<Sample | undefined> {
  const project = recheckProject(p);
  if (!project.ok) return project;
  const files = checkWriterFiles(p);
  if (!files.ok) return files;
  const guard = guardPath(p, FEEDBACK_PATH, 'read');
  if (!guard.ok) return guard;
  const stat = inspectPrivate(storePath(p, FEEDBACK_PATH), 'file');
  if (!stat.ok) return stat;
  if (stat.value === undefined || stat.value.size <= MAX_LOCKED_SCAN) return ok(undefined);
  const count = countEvents(p);
  return count.ok ? ok({ stat: stat.value, count: count.value }) : count;
}

function nextId(p: ProjectRef, deadline: Deadline, sample?: Sample): Result<string> {
  const current = inspectPrivate(storePath(p, FEEDBACK_PATH), 'file');
  if (!current.ok) return current;
  const file = current.value;
  if (sample !== undefined) {
    const { stat, count } = sample;
    if (file === undefined || !sameFile(file, stat).value || file.size !== stat.size ||
        file.mtimeNs !== stat.mtimeNs || file.ctimeNs !== stat.ctimeNs) return err('LOCK_BUSY');
    return ok(`fb-${count + 1}`);
  }
  if (file === undefined) return ok('fb-1');
  if (file.size > MAX_LOCKED_SCAN) return err('LOCK_BUSY');
  const count = countEvents(p, deadline);
  return count.ok ? ok(`fb-${count.value + 1}`) : count;
}

function appendUnderLock(
  p: ProjectRef, input: FeedbackInput, deadline: Deadline, sample: Sample | undefined, consent: (() => boolean) | undefined,
): Result<{ id: string }> {
  const guard = guardPath(p, FEEDBACK_PATH, 'write');
  if (!guard.ok) return guard;
  const state = readState(p);
  if (!state.ok) return state;
  const gen_feedback = state.value.gen_feedback + 1;
  if (!Number.isSafeInteger(gen_feedback)) return err('IO_ERROR');
  const id = nextId(p, deadline, sample);
  if (!id.ok) return id;
  const time = timeLeft(deadline);
  if (!time.ok) return time;
  // Tail repair changes the file too. Raise the generation before either change.
  if (consent !== undefined && !consent()) return err('NOT_ACTIVE');
  const raised = writeState(p, { ...state.value, gen_feedback });
  if (!raised.ok) return raised;
  const repairedAt = timeLeft(deadline);
  if (!repairedAt.ok) return repairedAt;
  const path = storePath(p, FEEDBACK_PATH);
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
  return async (p: ProjectRef, e: FeedbackInput, check?: () => boolean): Promise<Result<{ id: string }>> => {
    const input = parseFeedbackInput(e);
    if (!input.ok) return input;
    if (check !== undefined && typeof check !== 'function') return err('BAD_INPUT');
    const snapshot = check === undefined ? readConsent(p, process.env[NAMES.consentFileEnv]) : undefined;
    if (snapshot?.id === null) return err('NOT_ACTIVE');
    const consent = check ?? snapshot?.isCurrent;
    const note = await redactNote(input.value.note, makeRunner);
    // The read entry points do not load SQLite.
    try {
      const sample = sampleLog(p);
      if (!sample.ok) return sample;
      const { withLock } = await import('../lock.js');
      return withLock(p, WAIT_MS, CAPTURE_HOLD_MS, deadline => appendUnderLock(p, { ...input.value, note }, deadline, sample.value, consent));
    } catch {
      return err('INTERNAL');
    }
  };
}

export const appendFeedback = createFeedbackWriter(createRedactionRunner);
