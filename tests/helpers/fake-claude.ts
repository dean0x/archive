import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import { BLOCKED_AGENTS_FOLDER } from '../setup/inherited-env.js';

/** What the fake keeps for one server entry: the command, the arguments and the scope that `get` prints. */
export interface FakeEntry {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly scope?: 'local' | 'project' | 'user';
}

/** One call of the fake, as it saw it. */
export interface FakeCall {
  readonly argv: readonly string[];
  readonly cwd: string;
  /** The value of ARCHIVE_INTERNAL in the env of the call, or null. */
  readonly internal: string | null;
}

export interface FakeMode {
  readonly getFails?: boolean;
  readonly addFails?: boolean;
  readonly removeFails?: boolean;
  /** Sleep far longer than any time limit of a test, so that the caller has to stop it. */
  readonly hang?: boolean;
}

export interface FakeClaude {
  /** The folder with the `claude` executable. Put it first on a PATH. */
  readonly dir: string;
  /** The env of this process with the folder first on PATH. */
  readonly env: NodeJS.ProcessEnv;
  calls(): readonly FakeCall[];
  /** The entries of the local scope of one project, by the main checkout path that keys them. */
  entries(project: string): Readonly<Record<string, FakeEntry>>;
  seed(project: string, name: string, entry: FakeEntry): void;
  mode(mode: FakeMode): void;
  dispose(): void;
}

// The fake stores entries the way Claude Code does: the local scope is keyed by the path of the main checkout, so a
// linked worktree reads and writes the same key (probe TP-68). It knows only the three commands that the tool runs
// and refuses any other shape of argv with exit 2, so a change of the route fails a test. The one other call is the
// version probe of the curation install: `--version` prints a supported version and goes into no call record.
const SCRIPT = String.raw`const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const read = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return fallback; }
};
const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === '--version') {
  process.stdout.write('2.1.300 (Claude Code)\n', () => process.exit(0));
  return;
}
const cwd = process.cwd();
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ argv, cwd, internal: process.env.ARCHIVE_INTERNAL ?? null }) + '\n');
const mode = read('mode.json', {});

function projectKey(start) {
  try {
    const dot = path.join(start, '.git');
    if (fs.lstatSync(dot).isFile()) {
      const match = /^gitdir: (.+)\/worktrees\/[^/\n]+\s*$/.exec(fs.readFileSync(dot, 'utf8'));
      if (match) return path.dirname(match[1]);
    }
  } catch {}
  return start;
}

const SCOPES = {
  local: 'Local config (private to you in this project)',
  project: 'Project config (shared via .mcp.json)',
  user: 'User config (available in all your projects)',
};

function main() {
  const store = read('store.json', {});
  const key = projectKey(cwd);
  const entries = store[key] ?? {};
  const save = () => { store[key] = entries; fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify(store)); };
  const fail = (code, text) => { process.stderr.write(text + '\n'); process.exit(code); };
  const [group, verb, name] = argv;
  if (group !== 'mcp') fail(2, 'unknown command');
  if (verb === 'get' && argv.length === 3) {
    if (mode.getFails) fail(2, 'internal failure');
    const entry = entries[name];
    if (entry === undefined) fail(1, 'No MCP server named "' + name + '". Configured servers: ' + Object.keys(entries).join(', '));
    const lines = [name + ':', '  Scope: ' + SCOPES[entry.scope ?? 'local'], '  Status: \u2718 Failed to connect', '  Issue: CONNECTION_CLOSED: Connection closed', '  Type: stdio', '  Command: ' + entry.command];
    if (entry.args.length > 0) lines.push('  Args: ' + entry.args.join(' '));
    const variables = Object.entries(entry.env ?? {});
    if (variables.length > 0) lines.push('  Environment:');
    for (const [k, v] of variables) lines.push('    ' + k + '=' + v);
    lines.push('', 'To remove this server, run: claude mcp remove ' + name + ' -s local');
    process.stdout.write(lines.join('\n') + '\n');
  } else if (verb === 'add' && argv[2] === '--scope' && argv[3] === 'local' && argv[5] === '--' && argv.length >= 7) {
    const added = argv[4];
    if (mode.addFails) fail(1, 'failed to add');
    if (entries[added] !== undefined) fail(1, 'MCP server ' + added + ' already exists in local config');
    entries[added] = { command: argv[6], args: argv.slice(7), env: {}, scope: 'local' };
    save();
    process.stdout.write('Added stdio MCP server ' + added + ' to local config\n');
  } else if (verb === 'remove' && argv.length === 5 && argv[3] === '-s' && argv[4] === 'local') {
    if (mode.removeFails) fail(1, 'failed to remove');
    if (entries[name] === undefined) fail(1, 'No local-scoped MCP server found with name: ' + name);
    delete entries[name];
    save();
    process.stdout.write('Removed MCP server ' + name + ' from local config\n');
  } else {
    fail(2, 'unexpected arguments');
  }
}

if (mode.hang) setTimeout(() => process.exit(0), 600000);
else main();
`;

/** A fake `claude` on its own folder. Tests put `env` in the call; they never run the real binary. */
export function installFakeClaude(): FakeClaude {
  const dir = mkdtempSync(join(homedir(), 'fake-claude-'));
  const executable = join(dir, 'claude');
  writeFileSync(executable, `#!${process.execPath}\n${SCRIPT}`, { mode: 0o755 });
  chmodSync(executable, 0o755);
  writeFileSync(join(dir, 'calls.jsonl'), '');
  const readStore = (): Record<string, Record<string, FakeEntry>> => {
    try {
      return JSON.parse(readFileSync(join(dir, 'store.json'), 'utf8')) as Record<string, Record<string, FakeEntry>>;
    } catch {
      return {};
    }
  };
  return {
    dir,
    env: { ...process.env, PATH: [dir, process.env['PATH'] ?? ''].join(delimiter) },
    calls: () => readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(line => line !== '')
      .map(line => JSON.parse(line) as FakeCall),
    entries: project => readStore()[project] ?? {},
    seed: (project, name, entry) => {
      const store = readStore();
      writeFileSync(join(dir, 'store.json'), JSON.stringify({ ...store, [project]: { ...store[project], [name]: { env: {}, scope: 'local', ...entry } } }));
    },
    mode: mode => writeFileSync(join(dir, 'mode.json'), JSON.stringify(mode)),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** The env of this process with every PATH folder that holds a `claude` dropped, so that no `claude` is found and Git still is. */
export function envWithoutClaude(): NodeJS.ProcessEnv {
  const folders = (process.env['PATH'] ?? '').split(delimiter).filter(folder => folder !== '' && !existsSync(join(folder, 'claude')));
  return { ...process.env, PATH: folders.join(delimiter) };
}

/**
 * Put a fake `claude` first on the search path of this test file, so that `init` can install curation, whether the test
 * calls the commands in this process or starts the built bin. The path holds the real folder of the fake, because the
 * curation install refuses a `claude` behind a link. The old search path comes back after the last test.
 */
export function useFakeClaude(): () => FakeClaude {
  let claude: FakeClaude | undefined;
  let before: string | undefined;
  beforeAll(() => {
    before = process.env['PATH'];
    claude = installFakeClaude();
    // The folder of node can hold a real agent, so the blocked programs of the other agents come before it.
    const blocked = join(homedir(), BLOCKED_AGENTS_FOLDER);
    process.env['PATH'] = [realpathSync(claude.dir), blocked, dirname(process.execPath), before ?? '/usr/bin:/bin'].join(delimiter);
  });
  afterAll(() => {
    if (before === undefined) delete process.env['PATH'];
    else process.env['PATH'] = before;
    claude?.dispose();
  });
  return () => {
    if (claude === undefined) throw new Error('The fake claude is not installed before the first test');
    return claude;
  };
}
