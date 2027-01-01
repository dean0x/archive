import { createHash } from 'node:crypto';
import fs, {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err, ok, parseAgentKey } from '@internal/contract';
import type { AgentKey, FeedbackInput, ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { initializedRoot, installedRoot, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { BARRIER_CHILD_KILL_MS, makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { rolloutLine, thread, writeRollout } from '../../../tests/helpers/codex-rollout.js';
import { initGitRepo, runGit } from '../../../tests/helpers/git.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { captureSession, storedEvents } from '../../../tests/helpers/session-capture.js';
import { spawnReadyChild } from '../../../tests/helpers/spawn.js';
import { summaryEntry, userEntry } from '../../../tests/helpers/transcript.js';
import { queue, queueNames, runWorker, runWorkerOk, turn, workerEnv, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { addSession } from '../src/agents/add.js';
import { coverAllAgents } from '../src/agents/decision.js';
import type { FormSource } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_READERS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import { formSourceLocator, scanAgents } from '../src/agents/scan.js';
import * as tools from '../src/agents/tools.js';
import { writeConsentMark } from '../src/capture/consent.js';
import { MAINTENANCE_HOLD_MS } from '../src/deadline.js';
import { forgetSessions } from '../src/forget.js';
import { lockState } from '../src/lock.js';
import { forget, reindex, rerunRedaction } from '../src/maintenance.js';
import { checkActiveProject } from '../src/project.js';
import { redactText } from '../src/redact/engine.js';
import { rerunRedaction as rerunSessions } from '../src/redact/rerun.js';
import { REDACTION_DROP, createRedactionRunner } from '../src/redact/runner.js';
import type { RedactionRunner, ThreadRunner } from '../src/redact/runner.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { findHeader, writeHeader } from '../src/store/headers.js';
import { repairAtStart } from '../src/store/repair.js';
import { MAX_BATCH_EVENTS } from '../src/store/writer.js';
import { readState } from '../src/store/state.js';
import { createFeedbackWriter } from '../src/store/feedback.js';
import { AGENTS_PATH, FEEDBACK_PATH } from '../src/store/paths.js';
import { archivePath, storePath } from '../src/guards.js';
import { appendTombstone, readTombstones } from '../src/store/tombstones.js';

// The children run the built package: run `npm run build` first.
const interleaveChild = fileURLToPath(new URL('../../../tests/helpers/interleave-child.ts', import.meta.url));
const redactionWorker = new URL('../dist/redact/worker-entry.js', import.meta.url);
const NODE = ['--disable-warning=ExperimentalWarning'];

let p: ProjectRef;
const barriers: string[] = [];
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => {
  rmSync(p.root, { recursive: true });
  for (const dir of barriers.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const state = () => unwrap(readState(p));
const engine: ThreadRunner = { redact: (text, cap) => Promise.resolve(redactText(text, cap)), close: () => undefined, spent: () => false };
const dropping: ThreadRunner = { redact: () => Promise.resolve(ok(REDACTION_DROP)), close: () => undefined, spent: () => false };
const hits = (word: string): number => {
  const file = join(p.root, archivePath(`${NAMES.indexPrefix}${state().index_gen}${NAMES.databaseSuffix}`));
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?').get(word) as { n: number }).n;
  } finally {
    db.close();
  }
};

describe('reindex', () => {
  it('builds the next generation from the record, drops a tombstoned session and keeps the cursor', () => {
    captureIndexed(p, SESSION, [{ text: 'keepword one' }]);
    captureIndexed(p, OTHER_SESSION, [{ text: 'goneword two' }]);
    unwrap(appendTombstone(p, { sessionId: OTHER_SESSION, reason: 'forget', deletedAt: '2026-12-14T00:00:00Z' }));
    const before = state();
    expect(unwrap(reindex(p))).toEqual({ generation: before.index_gen + 1 });
    expect(state().index_gen).toBe(before.index_gen + 1);
    expect(state().published).toBe(before.published);
    expect(hits('keepword')).toBe(1);
    expect(hits('goneword')).toBe(0);
  });

  it('publishes the new generation but reports UNTRUSTED_FILE when an old generation fails its guard and stays', () => {
    captureIndexed(p, SESSION, [{ text: 'keepword one' }]);
    const old = join(p.root, archivePath(`${NAMES.indexPrefix}0${NAMES.databaseSuffix}`));
    chmodSync(old, 0o644);
    expect(reindex(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(state().index_gen).toBe(1);
    expect(hits('keepword')).toBe(1);
    expect(existsSync(old)).toBe(true);
  });
});

describe('forget', () => {
  it('forgets a session and reports it', () => {
    captureIndexed(p, SESSION, [{ text: 'forgetword one' }]);
    expect(unwrap(forget(p, [SESSION]))).toMatchObject({ sessions: 1, tombstoned: 1 });
    expect(hits('forgetword')).toBe(0);
  });

  it('refuses a list that is not a list of session ids', () => {
    expect(forget(p, 'not a list')).toEqual(err('BAD_INPUT'));
    expect(forget(p, [])).toEqual(err('BAD_INPUT'));
    expect(forget(p, ['../x'])).toEqual(err('BAD_INPUT'));
  });
});

describe('rerun with the sources that an environment names', () => {
  const env = (): NodeJS.ProcessEnv => ({ HOME: homedir() });
  const secret = ['zq8vx2', 'lm9rt4', 'wn7kd3'].join('');

  async function capturedWithDrops(): Promise<void> {
    unwrap(repairAtStart(p));
    const path = writeSession(p.root, SESSION, [userEntry(1, `please run the check\nMY_API_KEY=${secret}`, {}, p.root)]);
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }], runner: dropping });
    // An older rule set stored this session, so the pass has work for it.
    const header = unwrap(findHeader(p, SESSION));
    unwrap(writeHeader(p, { ...header, redaction: { rules: 'fixture', version: 0 }, redaction_floor: 0 }));
  }

  it('restores the redacted text from the source of the session', async () => {
    await capturedWithDrops();
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
    expect(unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }))).toMatchObject({ sessions: 1 });
    const [event] = storedEvents(p, SESSION);
    expect(event?.text).toContain('please run the check');
    expect(event?.text).not.toContain(secret);
  });

  it('uses stored text if the project became managed after the command resolved it', async () => {
    await capturedWithDrops();
    const bytes = projectBytes().replace(/\}$/u, ',"managed":true}');
    writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), bytes, { mode: 0o600 });
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }));
    expect(report.sourceMode).toBe('stored');
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
  });

  it('redacts the stored text when the environment names no Claude Code folder', async () => {
    await capturedWithDrops();
    expect(unwrap(await rerunRedaction(p, {}, { makeRunner: () => engine }))).toMatchObject({ sessions: 1 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
  });

  it('refuses an environment that is not an object with string values', async () => {
    for (const bad of [null, undefined, 'HOME=/x', 5, { HOME: 5 }, { [NAMES.claudeConfigDirEnv]: {} }]) {
      expect(await rerunRedaction(p, bad, { makeRunner: () => engine }), String(bad)).toEqual(err('BAD_INPUT'));
    }
    expect(existsSync(join(p.root, archivePath(NAMES.state)))).toBe(false);
  });
});

describe('rerun in managed mode', () => {
  const consentId = 'a'.repeat(32);
  const at = '2026-12-14T00:00:00.000Z';
  const consentPath = () => join(p.root, 'fixture-consent.json');
  const env = () => ({ ...workerEnv(p), [NAMES.consentFileEnv]: consentPath() });
  const consent = (state: string, time = at) => writeFileSync(consentPath(), JSON.stringify({
    v: 1, all: true, bundle: '1.0.0', projects: { [join(p.root, NAMES.gitDir)]: { state, id: consentId, at: time } },
  }), { mode: 0o600 });

  beforeEach(() => {
    rmSync(p.root, { recursive: true });
    const root = initializedRoot(true);
    const bytes = projectBytes().replace(/\}$/u, ',"managed":true}');
    writeFileSync(join(root, NAMES.dataDir, NAMES.project), bytes, { mode: 0o600 });
    p = unwrap(checkActiveProject(root));
    consent('on');
  });

  async function store(id = SESSION, runner = engine, entries = [userEntry(1, `source text for ${id}`, {}, p.root)]) {
    unwrap(writeConsentMark(p, id, consentId));
    const path = writeSession(p.root, id, [...entries, summaryEntry('untimed')]);
    queue(p, 'Stop', id);
    expect(unwrap(await runWorker(p, { runner }, env()))).toMatchObject({ done: 1, skippedSummaries: 1 });
    const header = unwrap(findHeader(p, id));
    unwrap(writeHeader(p, { ...header, redaction: { rules: 'fixture', version: 0 }, redaction_floor: 0 }));
    return path;
  }

  it('keeps stored text and event count when an older transcript has the same session id', async () => {
    await store();
    const before = storedEvents(p, SESSION).map(event => event.text);
    writeSession(p.root, SESSION, [userEntry(99, 'other text', { timestamp: '2026-12-13T00:00:00Z' }, p.root)]);
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }));
    expect(report).toMatchObject({ sessions: 1 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(before);
  });

  it('keeps stored text when an entry has the same id but another time', async () => {
    await store();
    const before = storedEvents(p, SESSION).map(event => event.text);
    writeSession(p.root, SESSION, [userEntry(1, 'other text', { timestamp: '2026-12-13T00:00:00Z' }, p.root)]);
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }));
    expect(report).toMatchObject({ sessions: 1, sourceMode: 'source' });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(before);
  });

  it('uses only stored text when consent ends before the last part of a transcript is read', async () => {
    const count = MAX_BATCH_EVENTS + 1;
    await store(SESSION, dropping, Array.from({ length: count }, (_, i) => userEntry(i + 1, `part ${i + 1}`, {}, p.root)));
    const redact: ThreadRunner['redact'] = (text, cap) => {
      if (text.startsWith('part ')) consent('off');
      return engine.redact(text, cap);
    };
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => ({ ...engine, redact }) }));
    expect(report).toMatchObject({ sessions: 1, sourceMode: 'stored' });
    const events = storedEvents(p, SESSION);
    // The helper reads one page of the events.
    expect(events).toHaveLength(MAX_BATCH_EVENTS);
    expect(events.every(event => event.text === REDACTION_DROP.text)).toBe(true);
  });

  it('uses stored text if consent ends before the first replay read', async () => {
    await store(SESSION, dropping);
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => {
      consent('off');
      return engine;
    } }));
    expect(report.sourceMode).toBe('stored');
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
  });

  it('uses the source with consent on and does not add a skipped summary', async () => {
    await store(SESSION, dropping);
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }));
    expect(report).toMatchObject({ sessions: 1, sourceMode: 'source' });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([`source text for ${SESSION}`]);
  });

  it.each(['off', 'invalid', 'future', 'no entry', 'unreadable', 'no variable', 'null byte'] as const)('uses only stored text with %s', async mode => {
    const path = await store(SESSION, dropping);
    const rerunEnv = env();
    if (mode === 'off') consent('off');
    if (mode === 'invalid') consent('unknown');
    if (mode === 'future') consent('on', '9999-01-01T00:00:00.000Z');
    if (mode === 'no entry') writeFileSync(consentPath(), '{"v":1,"all":true,"bundle":"1.0.0","projects":{}}');
    if (mode === 'unreadable') chmodSync(consentPath(), 0o644);
    if (mode === 'no variable') delete (rerunEnv as NodeJS.ProcessEnv)[NAMES.consentFileEnv];
    if (mode === 'null byte') rerunEnv[NAMES.consentFileEnv] += '\0';
    const opened = vi.spyOn(fs, 'openSync');
    syncBuiltinESMExports();
    try {
      const redacted = vi.fn(engine.redact);
      const report = unwrap(await rerunRedaction(p, rerunEnv, { makeRunner: () => ({ ...engine, redact: redacted }) }));
      expect(report).toMatchObject({ sessions: 1, sourceMode: 'stored' });
      expect(opened.mock.calls.some(([file]) => file === path)).toBe(false);
      expect(redacted).toHaveBeenCalledWith(REDACTION_DROP.text, expect.any(Number));
      expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
    } finally {
      opened.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('uses only stored text for later sessions after consent ends', async () => {
    await store(SESSION, dropping);
    await store(OTHER_SESSION, dropping);
    const seen: string[] = [];
    const redact: ThreadRunner['redact'] = (text, cap) => {
      if (text.startsWith('source text for ')) {
        seen.push(text);
        consent('off');
      }
      return engine.redact(text, cap);
    };
    const report = unwrap(await rerunRedaction(p, env(), { makeRunner: () => ({ ...engine, redact }) }));
    expect(report).toMatchObject({ sessions: 2, sourceMode: 'stored' });
    expect(seen).toHaveLength(1);
    const texts = [SESSION, OTHER_SESSION].flatMap(id => storedEvents(p, id).map(event => event.text));
    expect(texts).toEqual(expect.arrayContaining([seen[0], REDACTION_DROP.text]));
  });
});

describe('maintenance beside capture and appendFeedback', () => {
  const input: FeedbackInput = { kind: 'item_applied', item_id: 'fixture:1', session_id: null, citation: null, note: 'ok' };
  const feedbackIds = (): string[] => readFileSync(join(p.root, FEEDBACK_PATH), 'utf8').trimEnd().split('\n')
    .map(line => (JSON.parse(line) as { id: string }).id);

  it('turns both away with LOCK_BUSY during its hold, keeps the queued item and the feedback log, and takes both after the release', async () => {
    captureIndexed(p, SESSION, ['forgetword one']);
    const append = createFeedbackWriter(() => createRedactionRunner(redactionWorker));
    expect(await append(p, input)).toEqual(ok({ id: 'fb-1' }));
    writeSession(p.root, OTHER_SESSION, turn(p.root, 1));
    queue(p, 'Stop', OTHER_SESSION);

    // A real forget holds maint.db and the main lock, with its record generation raised, at its first locked step.
    const dir = makeBarrier();
    barriers.push(dir);
    const holder = spawnReadyChild(
      process.execPath, [...NODE, interleaveChild, 'forget', 'tombstone', dir, SESSION], 'never printed', p.root,
      BARRIER_CHILD_KILL_MS,
    );
    await waitForReach(dir, 'tombstone');

    expect(await append(p, input)).toEqual(err('LOCK_BUSY'));
    const blocked = await runWorker(p, { waitMs: 50 });
    expect(blocked.ok ? 'ok' : blocked.error.code).toBe('LOCK_BUSY');
    // Nothing was lost or half written during the hold: one feedback line, and the item is still queued.
    expect(feedbackIds()).toEqual(['fb-1']);
    expect(queueNames(p)).toHaveLength(1);
    expect(findHeader(p, OTHER_SESSION)).toEqual(err('NOT_FOUND'));

    release(dir, 'tombstone');
    expect(await holder.exit).toBe(0);
    expect(await append(p, input)).toEqual(ok({ id: 'fb-2' }));
    await runWorkerOk(p);
    expect(feedbackIds()).toEqual(['fb-1', 'fb-2']);
    expect(storedEvents(p, OTHER_SESSION)).toHaveLength(2);
    expect(queueNames(p)).toEqual([]);
    // The forget that held the lock finished, and it did not touch the capture.
    expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
    expect(unwrap(readTombstones(p)).map(tombstone => tombstone.session_id)).toEqual([SESSION]);
  });
});

describe('the hold deadline of a maintenance run', () => {
  /** A clock that the test moves. A slow step is a step that moves it past the hold deadline. */
  function slowClock() {
    let now = 0;
    return { clock: () => now, slow: () => { now += MAINTENANCE_HOLD_MS + 1; } };
  }

  it.each([['tombstone', 0], ['delete', 1]] as const)(
    'stops a forget at the next check after a slow %s step, releases the lock, and a retry finishes the delete',
    (slowStep, tombstones) => {
      captureIndexed(p, SESSION, ['forgetword one']);
      captureIndexed(p, OTHER_SESSION, ['keepword two']);
      const { clock, slow } = slowClock();
      const steps: string[] = [];
      const stopped = forgetSessions(p, [SESSION], {
        clock, onStep: step => { steps.push(step); if (step === slowStep) slow(); },
      });

      expect(stopped).toEqual(err('LOCK_BUSY'));
      // No step ran after the slow one: the deadline is checked between steps, so only that step overran.
      expect(steps.at(-1)).toBe(slowStep);
      expect(lockState(p)).toEqual(ok('free'));
      expect(unwrap(readTombstones(p))).toHaveLength(tombstones);
      // The step after the slow one did not run, so the session files are still there and the index is the old one.
      expect(unwrap(findHeader(p, SESSION)).session_id).toBe(SESSION);
      expect(hits('keepword')).toBe(1);

      expect(unwrap(forget(p, [SESSION]))).toMatchObject({ sessions: 1 });
      expect(findHeader(p, SESSION)).toEqual(err('NOT_FOUND'));
      expect(unwrap(readTombstones(p))).toHaveLength(1);
      expect(hits('forgetword')).toBe(0);
      expect(hits('keepword')).toBe(1);
    },
  );

  it('lets a rerun hold finish its one step after a slow step and releases the lock before the next step', async () => {
    captureIndexed(p, SESSION, ['wordone']);
    const { clock, slow } = slowClock();
    const locks: string[] = [];
    let slowed = false;
    const report = unwrap(await rerunSessions(p, {
      makeRunner: () => engine, ruleset: { rules: 'fixture', version: 9 }, clock,
      onStep: step => {
        // `lockState` takes the lock itself, so it is probed only at a step that runs outside the main lock.
        if (slowed && (step === 'sampled' || step === 'headers')) locks.push(String(unwrap(lockState(p))));
        if (step === 'events') {
          slow();
          slowed = true;
        }
      },
    }));

    expect(report).toMatchObject({ sessions: 1 });
    expect(slowed).toBe(true);
    expect(locks.length).toBeGreaterThan(0);
    expect(locks.every(state => state === 'free')).toBe(true);
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['wordone']);
  });
});

describe('rerun with the sources of other agents', () => {
  const codex = AGENT_READERS.find(reader => reader.agent === 'codex') as AgentReader;
  const gemini = AGENT_READERS.find(reader => reader.agent === 'gemini-cli') as AgentReader;
  const OTHERS = fixedTable('codex', 'gemini-cli');
  const AT = '2026-12-29T09:00:00.000Z';
  /** A command that names a listed file behind the size limit of a stored call. */
  const HIDDEN = `echo ${'a '.repeat(1_200)}; cat .env`;
  /** An invented value that no redaction rule masks, so only the rule for secret files keeps it out. */
  const VALUE = '4821-0093';
  const GEMINI_ID = '6f3fa78d-5ef3-4294-9c4e-b3a9a0f982cc';

  let home: string;
  let codexHome: string;
  beforeEach(() => {
    rmSync(p.root, { recursive: true });
    p = unwrap(checkActiveProject(installedRoot(true)));
    unwrap(repairAtStart(p));
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    home = mkdtempSync(join(homedir(), 'rerun-agents-'));
    codexHome = join(home, 'codex');
    unwrap(coverAllAgents(p, { table: OTHERS, clock: () => Date.parse('2026-12-20T00:00:00.000Z') }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  const env = (): NodeJS.ProcessEnv => ({ HOME: homedir(), CODEX_HOME: codexHome, GEMINI_CLI_HOME: join(home, 'gemini') });

  const codexRows = (command: string, output: string): string =>
    rolloutLine(AT, 'response_item', {
      type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: command }),
    }) + rolloutLine(AT, 'response_item', { type: 'function_call_output', call_id: 'c1', output });

  /** One Codex session of this project with one shell call. */
  function codexFile(n: number, command = HIDDEN, output = `KEY ${VALUE}`, cwd = p.root): string {
    const path = writeRollout(codexHome, thread(n), { cwd, at: AT });
    appendFileSync(path, codexRows(command, output));
    return path;
  }

  /** One Gemini CLI session of this project with one shell call. The reader reads its file from the start each time. */
  function geminiFile(command = HIDDEN, output = `KEY ${VALUE}`, name = 'session-2026-12-29T09-00-6f3fa78d.jsonl'): string {
    const data = join(home, 'gemini', '.gemini');
    const chats = join(data, 'tmp', 'work', 'chats');
    mkdirSync(chats, { recursive: true });
    writeFileSync(join(data, 'projects.json'), JSON.stringify({ projects: { [p.root]: 'work' } }));
    const path = join(chats, name);
    const projectHash = createHash('sha256').update(p.root).digest('hex');
    const call = {
      id: 'c1', name: 'run_shell_command', args: { command }, status: 'success', timestamp: AT,
      result: [{ functionResponse: { id: 'c1', name: 'run_shell_command', response: { output } } }],
    };
    writeFileSync(path, [
      { sessionId: GEMINI_ID, projectHash, startTime: AT, lastUpdated: AT, kind: 'main' },
      { id: 'm1', timestamp: AT, type: 'user', content: [{ text: 'Invented request.' }] },
      { id: 'm2', timestamp: AT, type: 'gemini', content: '', toolCalls: [call] },
    ].map(row => `${JSON.stringify(row)}\n`).join(''));
    return path;
  }

  const idOf = (agent: 'codex' | 'gemini-cli', nativeId: string): SessionId =>
    unwrap(sessionIdFor('reader', unwrap(parseAgentKey(agent)), nativeId));
  const codexId = (n: number): SessionId => idOf('codex', thread(n));
  const geminiId = (): SessionId => idOf('gemini-cli', GEMINI_ID);

  /**
   * Store the sessions as a version with an older tool table did: it read no command, so no rule for secret files found
   * one. Their floor is below the present rules, so the rerun does them.
   */
  async function storeOld(ids: readonly SessionId[], runner: RedactionRunner = linearRunner): Promise<void> {
    const older = vi.spyOn(tools, 'toolUseOf').mockReturnValue({ class: 'other', paths: [], commands: [] });
    unwrap(await scanAgents(p, { env: env(), runner: () => runner }));
    older.mockRestore();
    for (const id of ids) {
      const header = unwrap(findHeader(p, id));
      unwrap(writeHeader(p, { ...header, redaction: { rules: 'fixture', version: 0 }, redaction_floor: 0 }));
    }
  }

  const texts = (id: SessionId): string[] => storedEvents(p, id).map(event => event.text);
  const resultOf = (id: SessionId): string | undefined =>
    storedEvents(p, id).find(event => event.kind === 'tool_result')?.text;
  const rerunAgents = async () => unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }));
  const holds = (word: string): boolean => readdirSync(join(p.root, NAMES.dataDir), { recursive: true, withFileTypes: true })
    .some(found => found.isFile() && readFileSync(join(found.parentPath, found.name)).includes(word));

  /** Run with a spy on `openSync`, and say whether the run opened the file of `path`, by any way to its folder. */
  async function opens(path: string, act: () => Promise<unknown>): Promise<boolean> {
    const opened = vi.spyOn(fs, 'openSync');
    syncBuiltinESMExports();
    try {
      await act();
      return opened.mock.calls.some(([file]) => String(file).endsWith(basename(path)));
    } finally {
      opened.mockRestore();
      syncBuiltinESMExports();
    }
  }

  const decision = (): { agents: Record<string, unknown>; off: string[] } =>
    JSON.parse(readFileSync(storePath(p, AGENTS_PATH), 'utf8')) as { agents: Record<string, unknown>; off: string[] };
  const putDecision = (value: object): void => writeFileSync(storePath(p, AGENTS_PATH), JSON.stringify(value), { mode: 0o600 });
  const turnOffCodex = (): void => putDecision({ ...decision(), off: ['codex'] });

  /** The reader of Codex, with each source changed by `change`. */
  function codexSources(change: (source: FormSource, call: number) => FormSource) {
    const real = codex.source;
    let calls = 0;
    return vi.spyOn(codex, 'source').mockImplementation((session, key, owner) => {
      const made = real(session, key, owner);
      calls += 1;
      return made.ok ? ok(change(made.value, calls)) : made;
    });
  }

  it.each([
    ['Codex', () => codexFile(1), () => codexId(1)],
    ['Gemini CLI', () => geminiFile(), geminiId],
  ])('judges a cut call of %s by the source of its session, so its result goes', async (_name, make, id) => {
    const path = make();
    await storeOld([id()]);
    expect(resultOf(id())).toContain(VALUE);
    let report: Awaited<ReturnType<typeof rerunAgents>> | undefined;

    expect(await opens(path, async () => { report = await rerunAgents(); })).toBe(true);

    expect(report).toMatchObject({ sessions: 1, sourceMode: 'source' });
    expect(report).not.toHaveProperty('cut');
    expect(resultOf(id())).toBe(LISTED_FILE_DROP);
    expect(holds(VALUE)).toBe(false);
  });

  it.each([
    ['Codex', (output: string) => codexFile(1, 'ls src', output), () => codexId(1)],
    ['Gemini CLI', (output: string) => geminiFile('ls src', output), geminiId],
  ])('leaves no part of a secret that the size limit of a stored result of %s split', async (_name, make, id) => {
    const token = ['gh', 'p_', 'Ab1Cd2Ef3Gh4Ij5Kl6', 'Mn7Op8Qr9St0Uv1Wx2'].join('');
    const full = `${'a '.repeat(990)}${token}`;
    make(full);
    const asIs: RedactionRunner = {
      redact: (text, cap) => Promise.resolve(ok({ text: text.slice(0, cap), redactions: 0, truncated: text.length > cap })),
      close: () => undefined,
    };
    await storeOld([id()], asIs);
    expect(holds(token.slice(0, 16))).toBe(true);

    await rerunAgents();

    expect(resultOf(id()) === unwrap(redactText(full, 2_000)).text).toBe(true);
    expect(holds(token.slice(0, 12))).toBe(false);
  });

  it.each([
    'the agent off', 'no entry for the agent', 'a managed project', 'no install record', 'a file that Git tracks',
    'a session of another project', 'no source file',
  ] as const)('judges the stored text with %s', async mode => {
    if (mode === 'a file that Git tracks') codexHome = join(p.root, 'codex-home');
    const path = codexFile(1);
    await storeOld([codexId(1)]);
    const before = texts(codexId(1));
    if (mode === 'the agent off') turnOffCodex();
    if (mode === 'no entry for the agent') putDecision({ ...decision(), agents: {} });
    if (mode === 'a managed project') {
      const bytes = projectBytes().replace(/\}$/u, ',"managed":true}');
      writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), bytes, { mode: 0o600 });
    }
    if (mode === 'no install record') rmSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.install));
    if (mode === 'a file that Git tracks') runGit(p.root, ['add', '-f', path]);
    if (mode === 'a session of another project') {
      const other = join(home, 'other');
      mkdirSync(other);
      initGitRepo(other);
      codexFile(1, HIDDEN, `KEY ${VALUE}`, other);
    }
    if (mode === 'no source file') rmSync(path);

    const opened = await opens(path, async () => {
      expect(await rerunAgents()).toMatchObject({ sessions: 1, cut: [{ sessionId: codexId(1), calls: 1 }] });
    });

    expect(texts(codexId(1))).toEqual(before);
    // The start of a session file says its folder, so that one is opened. Its rows are not used.
    expect(opened).toBe(mode === 'a session of another project');
  });

  it('reads no further once the agent goes off after the first part of a source', async () => {
    codexFile(1);
    await storeOld([codexId(1)]);
    const before = texts(codexId(1));
    let reads = 0;
    codexSources(source => ({
      ...source,
      open: offsets => {
        const read = unwrap(source.open(offsets));
        const whole = unwrap(read.next());
        return ok({
          fromStart: read.fromStart,
          next: () => {
            reads += 1;
            if (reads > 1) return ok({ ...whole, rows: whole.rows.slice(1), done: true });
            turnOffCodex();
            return ok({ ...whole, rows: whole.rows.slice(0, 1), done: false });
          },
        });
      },
    }));

    await rerunAgents();

    expect(reads).toBe(1);
    expect(texts(codexId(1))).toEqual(before);
  });

  it('opens no source of a later session once the agent is off', async () => {
    codexFile(1);
    codexFile(2);
    await storeOld([codexId(1), codexId(2)]);
    const made = codexSources(source => ({
      ...source,
      open: offsets => {
        const read = unwrap(source.open(offsets));
        return ok({ fromStart: read.fromStart, next: () => { const chunk = read.next(); turnOffCodex(); return chunk; } });
      },
    }));

    await rerunAgents();

    expect(made).toHaveBeenCalledTimes(1);
    expect([resultOf(codexId(1)) === LISTED_FILE_DROP, resultOf(codexId(2)) === LISTED_FILE_DROP].toSorted())
      .toEqual([false, true]);
  });

  it('lists the sessions of the agents one time for a run', async () => {
    codexFile(1);
    codexFile(2);
    await storeOld([codexId(1), codexId(2)]);
    const listed = vi.spyOn(codex, 'list');

    expect(await rerunAgents()).toMatchObject({ sessions: 2 });

    expect(listed).toHaveBeenCalledTimes(1);
    expect([resultOf(codexId(1)), resultOf(codexId(2))]).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP]);
  });

  it('lists nothing for a store with sessions of Claude Code only', async () => {
    codexFile(1);
    captureIndexed(p, SESSION, ['forgetword one']);
    const header = unwrap(findHeader(p, SESSION));
    unwrap(writeHeader(p, { ...header, redaction: { rules: 'fixture', version: 0 }, redaction_floor: 0 }));
    const listed = vi.spyOn(codex, 'list');

    expect(await rerunAgents()).toMatchObject({ sessions: 1 });

    expect(listed).not.toHaveBeenCalled();
  });

  it('lists nothing when the caller can not read', () => {
    codexFile(1);
    const listed = vi.spyOn(codex, 'list');

    expect(formSourceLocator(p, { env: env() })(codexId(1), () => false).ok).toBe(false);
    expect(listed).not.toHaveBeenCalled();
    expect(formSourceLocator(p, { env: env() })(codexId(1), () => true).ok).toBe(true);
    expect(listed).toHaveBeenCalledTimes(1);
  });

  it.each(['its reader throws', 'a read of it throws', 'its file is above a limit', 'its database is busy'] as const)(
    'gives the next session its source when one session fails because %s', async fault => {
      codexFile(1);
      codexFile(2);
      await storeOld([codexId(1), codexId(2)]);
      const real = codex.source;
      let calls = 0;
      vi.spyOn(codex, 'source').mockImplementation((session, key, owner) => {
        calls += 1;
        const made = real(session, key, owner);
        if (calls > 1 || !made.ok) return made;
        if (fault === 'its reader throws') throw new Error('invented');
        if (fault === 'its database is busy') return err('LOCK_BUSY');
        if (fault === 'its file is above a limit') return err('INPUT_TOO_LARGE');
        return ok({ ...made.value, open: () => { throw new Error('invented'); } });
      });

      expect(await rerunAgents()).toMatchObject({ sessions: 2, cut: [{ calls: 1 }] });

      expect([resultOf(codexId(1)) === LISTED_FILE_DROP, resultOf(codexId(2)) === LISTED_FILE_DROP].toSorted())
        .toEqual([false, true]);
    });

  it('gives the sessions of the other agents their source when the list of one agent fails', async () => {
    codexFile(1);
    geminiFile();
    await storeOld([codexId(1), geminiId()]);
    vi.spyOn(gemini, 'list').mockImplementation(() => { throw new Error('invented'); });

    expect(await rerunAgents()).toMatchObject({ sessions: 2, cut: [{ sessionId: geminiId(), calls: 1 }] });

    expect(resultOf(codexId(1))).toBe(LISTED_FILE_DROP);
    expect(resultOf(geminiId())).toContain(VALUE);
  });

  it('finds a session whose files give it no id of its own, by the note of the scan', async () => {
    geminiFile();
    geminiFile(HIDDEN, `KEY ${VALUE}`, 'session-2026-12-29T09-01-6f3fa78d.jsonl');
    await storeOld([geminiId()]);

    await rerunAgents();

    expect(resultOf(geminiId())).toBe(LISTED_FILE_DROP);
  });

  it('changes no stored text, no seq and no key when the source holds other text now', async () => {
    const path = codexFile(1, 'ls src', 'the stored text');
    await storeOld([codexId(1)]);
    const rows = () => storedEvents(p, codexId(1)).map(event => [event.seq, event.source_uid, event.text]);
    const before = rows();
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll('ls src', 'ls lib').replaceAll('the stored text', 'another text')
      .replaceAll('Invented request.', 'Another request.'));

    expect(await rerunAgents()).toMatchObject({ sessions: 1 });

    expect(rows()).toEqual(before);
  });

  it('gives a session of `archive add` no source of a reader', async () => {
    codexFile(1);
    const sent = Buffer.from([
      { archive: 1, agent: 'my-agent', session: thread(1), folder: p.root }, { kind: 'prompt', text: 'Invented request.' },
    ].map(line => `${JSON.stringify(line)}\n`).join(''));
    expect(await addSession(p, sent, { env: {}, makeRunner: () => engine })).toMatchObject({ outcome: 'stored' });
    const added = unwrap(sessionIdFor('add', 'my-agent' as AgentKey, thread(1)));
    const made = vi.spyOn(codex, 'source');
    const locate = formSourceLocator(p, { env: env() });

    expect(locate(added).ok).toBe(false);
    expect(made).not.toHaveBeenCalled();
    expect(locate(codexId(1)).ok).toBe(true);
  });
});
