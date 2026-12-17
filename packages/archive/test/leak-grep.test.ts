import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import type { StdinRunVerdict } from '../../../tests/helpers/spawn.js';
import { assistantEntry, resultEntry, text, toolUse, userEntry } from '../../../tests/helpers/transcript.js';
import { queue, runWorkerOk, sourceFolderFor, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { checkActiveProject } from '../src/project.js';
import { PATH_GITLEAKS_RULES } from '../src/redact/rules.js';
import { createRedactionRunner } from '../src/redact/runner.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { findHeader } from '../src/store/headers.js';
import { RULE_SAMPLES } from './fixtures/rule-samples.js';

// The hook and the CLI run from the built bin, and the worker thread runs from the built package: run `npm run build` first.
const bin = fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url));
const workerEntry = new URL('../dist/redact/worker-entry.js', import.meta.url);

interface Secret {
  readonly rule: string;
  /** The bytes that a leak holds: the value as it is, or as a JSON string holds it. */
  readonly forms: readonly string[];
}

type Entry = Record<string, unknown> | string;
type Sample = (typeof RULE_SAMPLES)[string];

// A rule of the path kind judges a file name, never text. The name is no secret: the content of the file is.
const PATH_RULES: ReadonlySet<string> = new Set(PATH_GITLEAKS_RULES.map(rule => rule.id));
const SAMPLES = Object.entries(RULE_SAMPLES);
const rawOf = (rule: string, { text: sample, span }: Sample): string =>
  PATH_RULES.has(rule) ? ['file', 'content', rule].join('-') : sample.slice(span[0], span[1]);

/** The raw value of a text rule is its hand-written secret span. The raw value of a path rule is a file content. */
const SECRETS: readonly Secret[] = SAMPLES.map(([rule, sample]) => {
  const raw = rawOf(rule, sample);
  return { rule, forms: [...new Set([raw, JSON.stringify(raw).slice(1, -1)])] };
});

/** The rules whose raw value is found in the files of a folder, by a byte comparison. */
function leaksIn(folder: string): string[] {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name)));
  return leaksOf(files);
}

function leaksOf(files: readonly Buffer[]): string[] {
  return SECRETS
    .filter(secret => secret.forms.some(form => files.some(bytes => bytes.includes(form))))
    .map(secret => secret.rule);
}

/** Four entries for each rule. Each entry gives one event. The first entry is a user prompt, as a session starts. */
function entriesFor(cwd: string): { readonly entries: Entry[]; readonly textEvents: number; readonly droppedEvents: number } {
  const entries: Entry[] = [];
  let n = 0;
  let textEvents = 0;
  let droppedEvents = 0;
  SAMPLES.forEach(([rule, sample], index) => {
    const id = `toolu_${index}`;
    if (PATH_RULES.has(rule)) {
      // Read the file and print it: both results are dropped, whatever the content is.
      const content = rawOf(rule, sample);
      entries.push(
        userEntry((n += 1), `Use ${rule}`, {}, cwd),
        assistantEntry((n += 1), [toolUse(id, 'Read', { file_path: sample.text })], {}, cwd),
        resultEntry((n += 1), id, content, cwd),
        assistantEntry((n += 1), [toolUse(`${id}b`, 'Bash', { command: `cat ${sample.text}` })], {}, cwd),
        resultEntry((n += 1), `${id}b`, content, cwd),
      );
      droppedEvents += 2;
    } else {
      entries.push(
        userEntry((n += 1), `Use ${rule}:\n${sample.text}`, {}, cwd),
        assistantEntry((n += 1), [text(sample.text)], {}, cwd),
        assistantEntry((n += 1), [toolUse(id, 'Bash', { command: sample.text })], {}, cwd),
        resultEntry((n += 1), id, sample.text, cwd),
      );
      textEvents += 4;
    }
  });
  return { entries, textEvents, droppedEvents };
}

/** A line that is not valid JSON, and an entry of an unknown type: both hold every sample. */
function brokenEntries(): Entry[] {
  const all = SAMPLES.map(([rule, sample]) => (PATH_RULES.has(rule) ? '' : sample.text)).join('\n');
  return [`{"type":"user","message":${all}`, { type: 'unknown-type', note: all }];
}

let p: ProjectRef;
let sourceFolder: string;
let fixture: ReturnType<typeof entriesFor>;
/** The stdout and stderr of every hook and CLI run. */
const outputs: Buffer[] = [];

const hostile = (): string => SECRETS.map(secret => secret.forms[0]).join(' ');

function run(args: readonly string[], input: string): Exclude<StdinRunVerdict, { kind: 'harness-error' }> {
  const outcome = spawnWithStdin(process.execPath, [bin, ...args], {
    input, cwd: p.root, env: { ...process.env, [NAMES.claudeProjectDirEnv]: p.root },
  });
  if (outcome.kind === 'harness-error') throw outcome.error;
  outputs.push(Buffer.from(outcome.stdout), Buffer.from(outcome.stderr));
  return outcome;
}

beforeAll(async () => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  sourceFolder = sourceFolderFor(p.root);
  fixture = entriesFor(p.root);
  writeSession(p.root, SESSION, [...fixture.entries, ...brokenEntries()], sourceFolder);
  queue(p, 'Stop', SESSION);
  // The real runner: its worker thread holds the rules that the synchronous scan leaves out.
  const runner = createRedactionRunner(workerEntry);
  try {
    await runWorkerOk(p, { runner });
  } finally {
    runner.close();
  }
}, 60_000);
afterAll(() => { rmSync(p.root, { recursive: true }); });

it('finds a raw value of every rule in the source files, so that an empty result means redaction', () => {
  expect(SECRETS.length).toBeGreaterThan(200);
  expect(leaksIn(sourceFolder)).toEqual(SECRETS.map(secret => secret.rule));
});

it('uses a raw value that is long enough to be a meaningful search for every rule', () => {
  expect(Math.min(...SECRETS.map(secret => Math.min(...secret.forms.map(form => form.length))))).toBeGreaterThanOrEqual(8);
});

it('stores every entry of the fixture, with a redaction on each text sample and a drop on each file read', () => {
  expect(unwrap(findHeader(p, SESSION))).toMatchObject({ event_count: fixture.entries.length });
  const events = storedEvents(p, SESSION);
  expect(events.filter(event => event.redactions > 0)).toHaveLength(fixture.textEvents);
  expect(events.filter(event => event.text === LISTED_FILE_DROP)).toHaveLength(fixture.droppedEvents);
});

it('leaves no raw value in any file under the data folder', () => {
  expect(leaksIn(join(p.root, NAMES.dataDir))).toEqual([]);
});

it('prints no raw value from a hook with hostile input, and logs only codes', () => {
  const badId = run(['hook', 'Stop'], JSON.stringify({ hook_event_name: 'Stop', session_id: hostile(), agent_id: null }));
  const badJson = run(['hook', 'Stop'], `{"hook_event_name":"Stop","session_id":"${hostile()}`);
  expect(badId).toMatchObject({ kind: 'clean', stdout: '', stderr: '' });
  expect(badJson).toMatchObject({ kind: 'clean', stdout: '', stderr: '' });

  const log = readFileSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.errorLog), 'utf8');
  const lines = log.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  for (const line of lines) {
    expect(Object.keys(line).every(key => ['code', 'sessionId', 'seq'].includes(key))).toBe(true);
    expect(ERROR_CODES).toContain(line['code']);
  }
  expect(leaksIn(join(p.root, NAMES.dataDir))).toEqual([]);
});

it('prints no raw value from the CLI with hostile arguments, or from doctor', () => {
  for (const command of ['init', 'uninstall', 'doctor']) {
    const refused = run([command, hostile()], '');
    expect(refused).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
    expect(refused.stderr).toMatch(/^BAD_INPUT: /);
  }
  const doctor = run(['doctor'], '');
  expect(doctor.stdout.length + doctor.stderr.length).toBeGreaterThan(0);

  expect(outputs.length).toBeGreaterThan(0);
  expect(leaksOf(outputs)).toEqual([]);
  expect(leaksIn(join(p.root, NAMES.dataDir))).toEqual([]);
});
