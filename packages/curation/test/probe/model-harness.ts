import { spawn } from 'node:child_process';
import { err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { MAX_INPUT_CHARS, parseCuratorOutput } from '../../src/core/curator-io.js';
import type { PackedBatch } from '../../src/core/curator-io.js';
import { isTokenCount, readEnvelope } from '../../src/core/envelope.js';
import { curationErr, refused } from '../../src/core/errors.js';
import type { CurationResult, ShellResult } from '../../src/core/errors.js';
import { MIN_CLAUDE_VERSION, parseVersion, versionAtLeast } from '../../src/core/install.js';
import { parseCuratorModel } from '../../src/core/model.js';
import { MAX_CHECK_PROMPT_CHARS, MAX_SYSTEM_PROMPT_CHARS } from '../../src/core/prompts.js';
import { CLAUDE_CODE } from '../../src/core/runners.js';
import type { Runner } from '../../src/core/runners.js';
import { runCurator } from '../../src/shell/spawn.js';
import type { CuratorDeps, CuratorRun } from '../../src/shell/spawn.js';
import { oldArgs } from './legacy-haiku.js';
import { gptCheck, modelCases, packExtraction, packSecondLook } from './model-cases.js';
import type { ModelCase } from './model-cases.js';
import { isRecord, MAX_CALLS, objectOf, openLedger } from './model-ledger.js';
import type { Ledger } from './model-ledger.js';
import { checkVerdict, extractVerdict } from './model-verdict.js';

export const PARTS = ['gpt-check', 'old-haiku', 'new-haiku', 'new-sonnet', 'new-gpt'] as const;
type Part = typeof PARTS[number];
const MODEL_ENV = {
  'gpt-check': 'CURATION_PROBE_GPT', 'old-haiku': 'CURATION_PROBE_HAIKU', 'new-haiku': 'CURATION_PROBE_HAIKU',
  'new-sonnet': 'CURATION_PROBE_SONNET', 'new-gpt': 'CURATION_PROBE_GPT',
} as const satisfies Readonly<Record<Part, string>>;
const OLD_STRUCTURED_MIN = '2.1.354';
const OLD_PROMPT_CAP = 6_000;
const ANSWER_CAP = 8_000;
const STOP_CODES = new Set(['CURATION_SIGNED_OUT', 'CURATION_USAGE_LIMIT']);

interface Setup {
  readonly p: ProjectRef;
  readonly curator: CuratorDeps;
}

export interface ProbeDeps {
  readonly setup: (scratch: string) => ShellResult<Setup>;
  readonly pack?: (entry: ModelCase) => CurationResult<PackedBatch>;
}

interface Job {
  readonly id: string;
  readonly batch: PackedBatch;
}

function jobsOf(part: Part, pack: typeof packExtraction): ShellResult<readonly Job[]> {
  const cases = part === 'gpt-check' ? [gptCheck] : part === 'old-haiku' ? modelCases.filter(entry => !entry.id.startsWith('wish-')) : modelCases;
  const expected = part === 'gpt-check' ? 1 : part === 'old-haiku' ? 12 : 16;
  if (cases.length !== expected || new Set(cases.map(entry => entry.id)).size !== expected) return err('BAD_INPUT');
  const sources = cases.map(entry => ({ id: entry.id, result: pack(entry) }));
  if (part.startsWith('new-')) sources.push({ id: 'second-look', result: packSecondLook() });
  const jobs: Job[] = [];
  for (const { id, result } of sources) {
    if (!result.ok) return result;
    if (result.value.stdin.length > MAX_INPUT_CHARS || result.value.key === null) return curationErr('CURATION_LIMIT');
    const mode = id === 'second-look' ? 'check' : 'extract';
    if (result.value.mode !== mode) return curationErr('CURATION_SCHEMA');
    jobs.push({ id, batch: result.value });
  }
  return ok(jobs);
}

interface Selection {
  readonly part: Part;
  readonly model: string;
  readonly version: string;
}

function selection(part: Part, env: NodeJS.ProcessEnv): ShellResult<Selection> {
  const model = parseCuratorModel(env[MODEL_ENV[part]]);
  if (!model.ok) return model;
  const rawVersion = env.CURATION_PROBE_CLAUDE_VERSION;
  const version = rawVersion === undefined ? undefined : parseVersion(rawVersion);
  const minVersion = part === 'old-haiku' ? OLD_STRUCTURED_MIN : MIN_CLAUDE_VERSION;
  if (version === undefined || !versionAtLeast(version, minVersion)) return curationErr('CURATION_VERSION');
  return ok({ part, model: model.value, version });
}

function selectedArgs(part: Part, model: string, mode: Job['batch']['mode']): ShellResult<readonly string[]> {
  const argv = part === 'old-haiku' ? ok(oldArgs(model)) : CLAUDE_CODE.args({ mode, model, provider: undefined, schemaFile: '' });
  if (!argv.ok) return argv;
  const cap = part === 'old-haiku' ? OLD_PROMPT_CAP : mode === 'check' ? MAX_CHECK_PROMPT_CHARS : MAX_SYSTEM_PROMPT_CHARS;
  return (argv.value[argv.value.indexOf('--system-prompt') + 1]?.length ?? cap + 1) <= cap ? argv : curationErr('CURATION_LIMIT');
}

function answerOf(body: Readonly<Record<string, unknown>> | undefined, old: boolean): string | null {
  if (old && isRecord(body?.structured_output)) return JSON.stringify(body.structured_output);
  return typeof body?.result === 'string' ? body.result : null;
}

type Reply = Awaited<CuratorRun['result']>;

function judge(reply: Reply, answer: string | undefined, job: Job, scanSecrets: CuratorDeps['archive']['scanSecrets'], old: boolean) {
  if (!reply.ok) return { parse: reply, verdict: { status: 'fail', reason: reply.error.code } };
  if ('mode' in reply.value) return { parse: ok(Object.fromEntries(reply.value.verdicts)), verdict: checkVerdict(reply.value) };
  // The child returns the accepted deltas. Read the same text to report any rejected deltas too.
  const parsed = answer === undefined ? curationErr('CURATION_SCHEMA') : parseCuratorOutput(answer, { ...job.batch, scanSecrets });
  const verdict = parsed.ok && parsed.value.refusals.leftOut === 0 ? extractVerdict(job.id, reply.value, old)
    : { status: 'fail', reason: 'One or more deltas did not pass the parser.' };
  return { parse: { ...reply, ...(parsed.ok ? { refusals: parsed.value.refusals } : {}) }, verdict };
}

async function call(job: Job, pick: Selection, args: readonly string[], setup: Setup, ledger: Ledger): Promise<ShellResult<boolean>> {
  let reserved = false;
  let body: Readonly<Record<string, unknown>> | undefined;
  let accepted: string | undefined;
  let exit: number | null = null;
  const old = pick.part === 'old-haiku';
  const runner: Runner = { ...CLAUDE_CODE, args: () => ok(args), output: {
    ...CLAUDE_CODE.output,
    read: (stdout, code) => {
      body = objectOf(stdout);
      const output = readEnvelope(old && body !== undefined && isRecord(body.structured_output)
        ? JSON.stringify({ ...body, result: JSON.stringify(body.structured_output) }) : stdout, code);
      if (old && body?.subtype === 'error_max_structured_output_retries') {
        return { ...output, result: refused('CURATION_SCHEMA', 'answer-retries') };
      }
      if (output.result.ok) accepted = output.result.value;
      return output;
    },
  } };
  const spawnChild = setup.curator.spawn ?? ((file, argv, options) => spawn(file, [...argv], options));
  const run = runCurator({ p: setup.p, batch: job.batch, checkLaunch: () => {
    const next = ledger.reserve();
    reserved = next.ok;
    return next;
  } }, { ...setup.curator, runner, version: () => ok(pick.version), spawn: (file, argv, options) => {
    const child = spawnChild(file, argv, options);
    child.on('close', code => { exit = code; });
    return child;
  } });
  const reply = await run.result;
  if (!reserved) return reply.ok ? err('IO_ERROR') : reply;
  const grade = judge(reply, accepted, job, setup.curator.archive.scanSecrets, old);
  const saved = ledger.record({ part: pick.part, case: job.id, model: pick.model, exit,
    num_turns: isTokenCount(body?.num_turns) ? body.num_turns : null, usage: isRecord(body?.usage) ? body.usage : null,
    answer: answerOf(body, old)?.slice(0, ANSWER_CAP) ?? null, ...grade });
  return saved.ok ? ok(!reply.ok && STOP_CODES.has(reply.error.code)) : saved;
}

interface Outcome {
  readonly status: 'not-selected' | 'already-run' | 'complete' | 'capped' | 'stopped' | 'gpt-not-ready';
  readonly calls: number;
}

async function runJobs(pick: Selection, ledger: Ledger, deps: ProbeDeps): Promise<ShellResult<Outcome>> {
  const { count, lines } = ledger.state;
  if (count >= MAX_CALLS) return ok({ status: 'capped', calls: 0 });
  if (lines.some(line => line.part === pick.part)) return ok({ status: 'already-run', calls: 0 });
  if (pick.part === 'new-gpt' && !lines.some(line => line.part === 'gpt-check' && line.model === pick.model &&
      isRecord(line.verdict) && line.verdict.status === 'pass')) return ok({ status: 'gpt-not-ready', calls: 0 });
  const jobs = jobsOf(pick.part, deps.pack ?? packExtraction);
  if (!jobs.ok) return jobs;
  const args = new Map<Job['batch']['mode'], readonly string[]>();
  for (const mode of new Set(jobs.value.map(job => job.batch.mode))) {
    const argv = selectedArgs(pick.part, pick.model, mode);
    if (!argv.ok) return argv;
    args.set(mode, argv.value);
  }
  const setup = deps.setup(ledger.dir);
  if (!setup.ok) return setup;
  let calls = 0;
  for (const job of jobs.value) {
    if (count + calls >= MAX_CALLS) return ok({ status: 'capped', calls });
    const argv = args.get(job.batch.mode);
    if (argv === undefined) return err('BAD_INPUT');
    const done = await call(job, pick, argv, setup.value, ledger);
    if (!done.ok) return done;
    calls += 1;
    if (done.value) return ok({ status: 'stopped', calls });
  }
  return ok({ status: 'complete', calls });
}

export async function runModelPart(env: NodeJS.ProcessEnv, deps: ProbeDeps): Promise<ShellResult<Outcome>> {
  const value = env.CURATION_PROBE_PART;
  if (value === undefined) return ok({ status: 'not-selected', calls: 0 });
  const part = PARTS.find(name => name === value);
  if (part === undefined) return err('BAD_INPUT');
  const pick = selection(part, env);
  if (!pick.ok) return pick;
  const ledger = openLedger(env.CURATION_PROBE_DIR);
  if (!ledger.ok) return ledger;
  let outcome: ShellResult<Outcome>;
  try {
    outcome = await runJobs(pick.value, ledger.value, deps);
  } catch {
    outcome = err('IO_ERROR');
  }
  const released = ledger.value.release();
  return outcome.ok && !released.ok ? released : outcome;
}
