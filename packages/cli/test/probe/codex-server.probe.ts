import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { coverAllAgents } from '../../../archive/src/agents/decision.js';
import { listProject } from '../../../archive/src/install/machine-file.js';
import { AGENT_INSTRUCTIONS } from '../../../archive/src/mcp/instructions.js';
import { readEvents } from '../../../archive/src/api.js';
import { checkActiveProject } from '../../../archive/src/project.js';
import { scanAllHeaders } from '../../../archive/src/store/headers.js';
import { repairAtStart } from '../../../archive/src/store/repair.js';
import { encodeIndexFile } from '../../../curation/src/core/hook-files.js';
import { INSTALL_RECORD_NAME, encodeInstallRecord } from '../../../curation/src/core/install.js';
import { CONTEXT_FRAME } from '../../../curation/src/core/render.js';
import { writeGuarded } from '../../../curation/src/shell/guarded-file.js';
import { archive } from '../../../curation/src/shell/ports.js';
import { itemId } from '../../../curation/test/fixtures/curation-store.js';
import { activeBin } from '../../../../tests/helpers/active-bin.js';
import { activeTable } from '../../../../tests/helpers/agent-server.js';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Running, Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { OTHER_ID, PROJECT_ID, initializedRoot, projectBytes, unwrap } from '../../../../tests/helpers/archive-project.js';
import { waitFor } from '../../../../tests/helpers/built-bin.js';
import { SESSION } from '../../../../tests/helpers/capture-batch.js';
import { connectAppServer } from '../../../../tests/helpers/codex-app-server.js';
import type { AppServer } from '../../../../tests/helpers/codex-app-server.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelRequest, Reply } from '../../../../tests/helpers/fake-model.js';
import { runGit } from '../../../../tests/helpers/git.js';
import { captureIndexed } from '../../../../tests/helpers/recall-fixture.js';

// An opt-in probe of the real Codex program with our MCP server. It runs only with ARCHIVE_PROOF=1, after `npm run build`.
// It uses one exact version in a scratch folder with a scratch home, and a model server on this machine. Codex starts
// a copy of the built bin in which Codex is active. The runs come first, so that they share one wait. Each test states
// a fact that such a run showed. All text is invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const VERSION = '0.180.0';
/** A worker makes a full scan at most one time in 60 seconds, so the last turn of a run can wait that long. */
const STORED_MS = 90_000;
const THIRD_ID = '12345678-1234-4234-8234-123456789fed';

interface Shop {
  readonly p: ProjectRef;
  /** A text that only the store of this project holds. */
  readonly fact: string;
  readonly note: string;
}

/** A project on the machine list of the scratch home, with one stored session, one active note and Codex joined. */
function shop(name: string, id: string, home: string): Shop {
  const root = initializedRoot(true);
  writeFileSync(join(root, NAMES.dataDir, NAMES.project), projectBytes(id), { mode: 0o600 });
  writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), `${id}\n`, { mode: 0o600 });
  runGit(root, ['commit', '--allow-empty', '-m', 'first']);
  const p = unwrap(checkActiveProject(root));
  const fact = `the invented ${name} migration failed`;
  const note = `lesson: Check the ${name} shop before a commit.`;
  unwrap(repairAtStart(p));
  captureIndexed(p, SESSION, [{ text: fact, kind: 'assistant' }], { git_branch: 'main' });
  unwrap(coverAllAgents(p, { table: activeTable() }));
  unwrap(listProject(p, home));

  // Curation uses the built archive, so its reference comes from that module.
  const own = unwrap(archive.checkActiveProject(root));
  unwrap(archive.writeAnchorSibling(own, INSTALL_RECORD_NAME, encodeInstallRecord({ path: '/a/b', dev: '1', ino: '2' })));
  mkdirSync(join(root, NAMES.dataDir, NAMES.curationDir), { recursive: true, mode: 0o700 });
  const items = [{ id: itemId('note'), title: 'Title', body: 'Body', why: 'Reason' }];
  const bytes = encodeIndexFile({ project: own.projectId, generation: 1, revision: 1, text: `${CONTEXT_FRAME}${note}`, items });
  if (!bytes.ok) throw new Error(bytes.error.code);
  const written = writeGuarded(own, 'index.json', bytes.value, { archive });
  if (!written.ok) throw new Error(written.error.code);
  return { p, fact, note };
}

const textOf = (request: ModelRequest | undefined): string => JSON.stringify(request?.body ?? {});
const count = (text: string, part: string): number => text.split(JSON.stringify(part).slice(1, -1)).length - 1;
/** The texts of the sessions that another agent wrote into the store. A worker can write at the same time. */
const stored = (p: ProjectRef): string[] => unwrap(scanAllHeaders(p)).filter(header => header.session_id !== SESSION)
  .flatMap(header => {
    const read = readEvents(p, header.session_id, { limit: 1_000 });
    return read.ok ? read.value.events.map(event => event.text) : [];
  });
/** The last answer of each run that has to reach the store of its project. */
const LAST = [
  ['red', 'Invented answer one.'], ['red', 'Invented answer two.'], ['blue', 'Invented answer two.'],
  ['green', 'Invented answer with no call.'], ['blue', 'Invented answer before the stop.'],
  ['blue', 'Invented answer after the stop.'],
] as const;

const SEARCH = { name: 'search', namespace: `mcp__${NAMES.mcpServer}`, args: JSON.stringify({ query: 'invented migration' }) };
const searchAs = (id: string): Reply => ({ calls: [{ id, ...SEARCH }] });

describe.runIf(ACTIVE)(`codex ${VERSION} with the archive server`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  let binary = '';
  let red: Shop;
  let blue: Shop;
  let green: Shop;
  const exits: (number | null)[] = [];
  /** The requests of the first run. */
  let one: readonly ModelRequest[] = [];
  /** How many times the last request of a thread in red, then in blue, holds the fact of red and the fact of blue. */
  const seen: number[][] = [];

  const config = (): string => [
    'model = "gpt-5.5"', 'model_provider = "fake"', 'check_for_update_on_startup = false',
    '[model_providers.fake]', 'name = "fake"', `base_url = "${model.url}"`, 'wire_api = "responses"',
    'request_max_retries = 0', 'stream_max_retries = 0', '[analytics]', 'enabled = false', '',
  ].join('\n');
  const register = async (bin: string, env: NodeJS.ProcessEnv): Promise<void> => {
    const added = await scratch.run(binary, ['mcp', 'add', NAMES.mcpServer, '--', process.execPath, bin, 'mcp', '--agent', 'codex'],
      { env, cwd: scratch.work, timeoutMs: 30_000 });
    if (added.status !== 0) throw new Error(added.stderr.slice(-800));
  };
  const exec = async (at: Shop, prompt: string, extra: Readonly<Record<string, string>> = {}): Promise<void> => {
    const exit = await scratch.run(binary, ['exec', '--skip-git-repo-check', prompt],
      { env: scratch.env(extra), cwd: at.p.root, timeoutMs: 60_000 });
    exits.push(exit.status);
  };
  /** The app server runs in a folder that is no project. */
  const serve = async (): Promise<{ readonly running: Running; readonly server: AppServer }> => {
    const running = scratch.start(binary, ['app-server'], { env: scratch.env({}), cwd: scratch.work, timeoutMs: 120_000 });
    return { running, server: await connectAppServer(running, () => undefined) };
  };
  const thread = async (server: AppServer, at: Shop): Promise<string> => (await server.call('thread/start', {
    cwd: at.p.root, approvalPolicy: 'untrusted', sandbox: 'read-only',
  })).thread.id;
  const turn = async (server: AppServer, threadId: string, prompt: string, replies: readonly Reply[]): Promise<void> => {
    model.next(...replies);
    const started = await server.call('turn/start', { threadId, input: [{ type: 'text', text: prompt }] });
    await server.notice('turn/completed', params => params.turn.id === started.turn.id);
  };

  beforeAll(async () => {
    scratch = createScratch('codex-server');
    model = await startFakeModel();
    const installed = await scratch.install('codex', '@openai/codex', VERSION);
    binary = join(installed, '..', 'codex-darwin-arm64', 'vendor', 'aarch64-apple-darwin', 'bin', 'codex');
    red = shop('red', PROJECT_ID, scratch.home);
    blue = shop('blue', OTHER_ID, scratch.home);
    green = shop('green', THIRD_ID, scratch.home);
    const bin = activeBin(scratch.folder('bin'), 'codex');
    writeFileSync(join(scratch.folder('home', '.codex'), 'config.toml'), config());
    writeFileSync(join(scratch.folder('home', 'moved'), 'config.toml'), config());
    await register(bin, scratch.env({}));
    await register(bin, scratch.env({ CODEX_HOME: join(scratch.home, 'moved') }));

    model.next(
      { calls: [{ id: 'call_find', name: 'tool_search', args: '{"query": "archive search"}', kind: 'tool-search' }] },
      searchAs('call_one'), searchAs('call_two'), { text: 'Invented answer one.' },
    );
    await exec(red, 'Invented prompt one.');
    one = [...model.requests];

    // No tool call, so only the end of the server can wake the reader for this turn.
    model.next({ text: 'Invented answer with no call.' });
    await exec(green, 'Invented prompt with no call.');

    const { server } = await serve();
    const threads = [await thread(server, red), await thread(server, blue)];
    for (const id of threads) {
      await turn(server, id, 'Invented prompt two.', [searchAs('call_open'), { text: 'Invented answer two.' }]);
      const text = textOf(model.requests.at(-1));
      seen.push([count(text, red.fact), count(text, blue.fact)]);
    }
    await server.close();

    const hard = await serve();
    await turn(hard.server, await thread(hard.server, blue), 'Invented prompt three.', [{ text: 'Invented answer before the stop.' }]);
    hard.running.kill();
    await hard.running.exit;
    model.next({ text: 'Invented answer after the stop.' });
    await exec(blue, 'Invented prompt four.');

    model.next({ text: 'Invented answer of a moved home.' });
    await exec(green, 'Invented prompt five.', { CODEX_HOME: join(scratch.home, 'moved') });
    await waitFor(() => LAST.every(([name, text]) => stored({ red, blue, green }[name].p).includes(text)), STORED_MS);
  }, 600_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    for (const each of [red, blue, green]) rmSync(each.p.root, { recursive: true, force: true });
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  it('shows the model the first line of our instructions at the start, and neither the rest nor a lesson', () => {
    expect([exits, model.waiting(), one.length]).toEqual([[0, 0, 0, 0], 0, 4]);
    const [line = '', rest = ''] = AGENT_INSTRUCTIONS.split('\n\n');
    const text = textOf(one[0]);
    expect([count(text, line), count(text, rest), count(text, red.note)]).toEqual([1, 0, 0]);
  });

  it('gives the model the whole instructions with the result of its tool search', () => {
    expect([count(textOf(one[1]), AGENT_INSTRUCTIONS), count(textOf(one[1]), red.note)]).toEqual([1, 0]);
  });

  it('brings the lessons to the model one time, with the reply of the first search', () => {
    const text = textOf(one[3]);
    expect([count(textOf(one[2]), red.note), count(text, red.note), count(text, red.fact), count(text, blue.note)]).toEqual([1, 1, 2, 0]);
  });

  it('serves each of two open projects its own store', () => {
    expect(seen).toEqual([[1, 0], [0, 1]]);
  });

  it.each(LAST)('stores the last turn of each run in %s: %s', (name, text) => {
    expect(stored({ red, blue, green }[name].p)).toContain(text);
  });

  it('stores no session in another project', () => {
    expect(stored(red.p).filter(text => /stop|no call/u.test(text))).toEqual([]);
    expect(stored(blue.p).filter(text => /one\.|no call/u.test(text))).toEqual([]);
    expect(stored(green.p).filter(text => /one\.|two\.|stop/u.test(text))).toEqual([]);
  });

  it('gives our server no CODEX_HOME, so a run with a moved home is not stored', () => {
    expect(stored(green.p)).not.toContain('Invented answer of a moved home.');
  });
});
