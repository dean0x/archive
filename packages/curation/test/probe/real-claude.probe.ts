import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { REVIEW_INTERVAL_MS } from '../../src/core/schedule.js';
import { parseDelta, readReplyNotes } from '../../src/core/schema.js';
import { git } from '../../src/shell/git.js';
import { install } from '../../src/shell/install.js';
import type { EnvMap } from '../../src/shell/install.js';
import { archive, noStages } from '../../src/shell/ports.js';
import { CHILD_KILL_GRACE_MS, CHILD_TIMEOUT_MS, runCurator } from '../../src/shell/spawn.js';
import type { CuratorRequest, CuratorRun, SpawnChild } from '../../src/shell/spawn.js';
import { stoppedClock } from '../fixtures/busy.js';
import { sessionId } from '../fixtures/real-archive.js';
import { DAY, T0, createRig } from '../fixtures/worker-rig.js';
import type { Rig } from '../fixtures/worker-rig.js';

// An opt-in probe of the real `claude` command (AC-18). It runs only with CURATION_REAL_CLAUDE=1 (the real command
// and the model in PROBE_MODEL) or CURATION_REAL_CLAUDE=fake (the fake command with the expected reply, a dry run of
// this file). Each known-lessons case is one worker run on a real store, and the first lesson case gets one more run:
// the review. The probe adds `--model` to the real argument list and changes nothing else. Each run appends one JSON
// line to the file in PROBE_REPORT: the case, the outcome, the store result, the envelope fields, the model text of
// `result` (at most REPLY_CAP characters; every input is synthetic, so the text holds no real data) and the first parse
// step that the text fails. A noise case passes with no delta or with candidates only (AC-20).

const MODE = process.env.CURATION_REAL_CLAUDE;
const MODEL = process.env.PROBE_MODEL ?? '';
const REPORT = process.env.PROBE_REPORT ?? '';
const REAL = MODE === '1';
const ACTIVE = REAL || MODE === 'fake';
const RUN_MS = CHILD_TIMEOUT_MS + 4 * CHILD_KILL_GRACE_MS;
const USER_HOME = userInfo().homedir;
const CLAUDE_DIR = join(USER_HOME, '.local', 'bin');
const FAKE = fileURLToPath(new URL('../fixtures/fake-claude.mjs', import.meta.url));
const NODE_DIR = dirname(process.execPath);
const ENVELOPE_KEYS = ['type', 'subtype', 'is_error', 'num_turns', 'duration_ms', 'total_cost_usd', 'usage', 'modelUsage'] as const;
const REPLY_CAP = 8_000;
const FENCED = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/u;

interface LessonCase {
  readonly id: string;
  readonly language: string;
  readonly sessions: ReadonlyArray<readonly string[]>;
  readonly reply: ReadonlyArray<{ readonly kind: 'add'; readonly cite: ReadonlyArray<readonly [number, number]>; readonly fields: Record<string, string> }>;
  readonly expect: { readonly result: 'lesson' | 'candidate' | 'no-delta'; readonly type?: string };
}

const LESSONS: { readonly cases: readonly LessonCase[] } = JSON.parse(
  readFileSync(new URL('../fixtures/lessons/known-lessons.json', import.meta.url), 'utf8'),
);

const made: string[] = [];
afterAll(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(path);
  return path;
}

function record(line: Readonly<Record<string, unknown>>): void {
  if (REPORT !== '') appendFileSync(REPORT, `${JSON.stringify(line)}\n`);
}

/**
 * The first step of the reply parse that the model text fails: `wrapper` (text around the JSON or a fence of another
 * form), `json` (no valid JSON), `shape` (the strict delta schema) or `binding` (it passes the schema, so a later check
 * of the batch, the notes or the text refused it). The probe only names the step; the parse of the worker decides.
 */
function stepOf(text: string): string {
  const trimmed = text.trim();
  const inner = trimmed.startsWith('```') ? FENCED.exec(trimmed)?.[1] : trimmed;
  if (inner === undefined || !inner.trimStart().startsWith('{')) return 'wrapper';
  let reply: unknown;
  try {
    reply = JSON.parse(inner);
  } catch {
    return 'json';
  }
  const notes = readReplyNotes(reply);
  return notes.ok && notes.value.every(note => parseDelta(note).ok) ? 'binding' : 'shape';
}

/** The envelope fields of the child's stdout, the model text with a cap, and the parse step that the text fails. */
function envelopeOf(stdout: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed !== 'object' || parsed === null) return { unparsed: true };
    const fields: Record<string, unknown> = {};
    for (const key of ENVELOPE_KEYS) if (key in parsed) fields[key] = (parsed as Record<string, unknown>)[key];
    const text: unknown = (parsed as Record<string, unknown>)['result'];
    if (typeof text === 'string') {
      fields['reply'] = text.slice(0, REPLY_CAP);
      fields['replyChars'] = text.length;
      fields['step'] = stepOf(text);
    }
    return fields;
  } catch {
    return { unparsed: true, bytes: stdout.length };
  }
}

interface Model {
  readonly curator: (request: CuratorRequest) => CuratorRun;
  /** The envelope fields of each finished child, in order. */
  readonly envelopes: Record<string, unknown>[];
  /** The fake reply of the next call. The real command ignores it. */
  readonly reply: (text: string) => void;
}

/** Install the command for the project, and give the curator that runs it through the real model child. */
function installModel(rig: Rig, fakeReply: string): Model {
  const dir = REAL ? CLAUDE_DIR : folder('probe-tools-');
  const modeFile = join(dir, 'mode.json');
  if (!REAL) {
    copyFileSync(FAKE, join(dir, 'claude'));
    chmodSync(join(dir, 'claude'), 0o755);
    writeFileSync(modeFile, JSON.stringify({ mode: 'valid', reply: fakeReply }));
  }
  const installed = install(rig.project.project, {
    archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock, nameSuffix: () => 'probesuffix',
    env: (): EnvMap => ({ PATH: REAL ? dir : `${dir}:${NODE_DIR}:/usr/bin:/bin` }), cwd: () => USER_HOME,
  });
  if (!installed.ok) throw new Error(`install ${installed.error.code}`);
  const tmp = folder('probe-tmp-');
  const env = (): EnvMap => ({
    PATH: REAL ? `${dir}:/usr/bin:/bin` : `${NODE_DIR}:/usr/bin:/bin`, HOME: USER_HOME, USER: userInfo().username,
    LANG: 'C.UTF-8', TMPDIR: tmp,
  });
  const envelopes: Record<string, unknown>[] = [];
  const withModel: SpawnChild = (file, args, options) => {
    const child = spawn(file, [...args, ...(MODEL === '' ? [] : ['--model', MODEL])], options);
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    child.on('close', code => { envelopes.push({ exit: code, ...envelopeOf(Buffer.concat(chunks).toString('utf8')) }); });
    return child;
  };
  return {
    curator: request => runCurator(request, { archive: rig.tap.archive, env, spawn: withModel }),
    envelopes,
    reply: text => { if (!REAL) writeFileSync(modeFile, JSON.stringify({ mode: 'valid', reply: text })); },
  };
}

function cannedReply(entry: LessonCase): string {
  const deltas = entry.reply.map(({ kind, cite, fields }) => ({
    kind, fields, citations: cite.map(([session, seq]) => `${sessionId(session + 1)}#${seq}`),
  }));
  return JSON.stringify({ deltas });
}

function resultOf(rig: Rig): string {
  const items = rig.snapshot().items;
  if (items.length === 0) return 'no-delta';
  return items.map(item => `${item.state === 'active' ? 'lesson' : item.state}:${String(item.fields.type)}`).join(',');
}

const FIRST_LESSON = LESSONS.cases.find(entry => entry.expect.result === 'lesson')?.id;

// AC-20: a one-off noise case must stay a candidate or give no delta. The expected value in the fixture is the result
// of its canned reply; a real model that sends no delta also keeps the rule.
const NOISE_EXPECT = 'no-delta or candidates only';
const isNoise = (id: string): boolean => id.startsWith('noise-');
const noiseKept = (result: string): boolean => result === 'no-delta' || result.split(',').every(item => item.startsWith('candidate:'));
// A lesson case keeps its expected item. A second rule that the user stated once may stay a candidate (AC-20).
const LESSON_EXPECT = 'the expected item, plus candidates only';
const lessonKept = (wanted: string) => (result: string): boolean => {
  const items = result.split(',');
  return items.filter(item => item === wanted).length === 1 &&
    items.every(item => item === wanted || item.startsWith('candidate:'));
};

describe.runIf(ACTIVE)(`AC-18 the real model call (${REAL ? MODEL || 'default model' : 'fake command'})`, () => {
  it.each(LESSONS.cases.map(entry => [entry.id, entry] as const))('%s', async (id, entry) => {
    const rig = createRig();
    entry.sessions.forEach((texts, index) => rig.writer.capture(sessionId(index + 1), texts));
    const model = installModel(rig, cannedReply(entry));

    const outcome = await rig.go({ curator: model.curator });
    const result = resultOf(rig);
    const wanted = entry.expect.result === 'no-delta' ? 'no-delta' : `${entry.expect.result}:${entry.expect.type}`;
    const kept = isNoise(id) ? noiseKept : wanted === 'no-delta' ? (text: string) => text === wanted : lessonKept(wanted);
    const pass = kept(result);
    record({ case: id, language: entry.language, run: 'extract', outcome, result, expect: isNoise(id) ? NOISE_EXPECT : wanted, pass, envelope: model.envelopes.at(-1) });
    expect.soft(outcome.status).toBe('committed');
    expect.soft(result, isNoise(id) ? NOISE_EXPECT : `${wanted}: ${LESSON_EXPECT}`).toSatisfy(kept);

    if (id !== FIRST_LESSON) return;
    model.reply(JSON.stringify({ deltas: [] }));
    rig.advance(REVIEW_INTERVAL_MS + DAY);
    const review = await rig.go({ curator: model.curator });
    record({ case: id, run: 'review', outcome: review, result: resultOf(rig), envelope: model.envelopes.at(-1) });
    expect.soft(review).toMatchObject({ status: 'committed', mode: 'review' });
  }, 2 * RUN_MS);
});
