import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The programs of other agents that a test can fake. */
export type FakeProgram = 'codex' | 'pi' | 'qwen' | 'gemini';

/** One call of a fake, as it saw it. */
export interface FakeAgentCall {
  readonly program: FakeProgram;
  readonly argv: readonly string[];
  readonly cwd: string;
  /** The value of ARCHIVE_INTERNAL in the env of the call, or null. */
  readonly internal: string | null;
  /** The variables of the agents that were set in the env of the call. */
  readonly variables: Readonly<Record<string, string>>;
}

export interface FakeAgentMode {
  readonly getFails?: boolean;
  readonly addFails?: boolean;
  readonly removeFails?: boolean;
  /** `add` also writes this field into the entry that it makes. */
  readonly extra?: Readonly<Record<string, unknown>>;
  /** Sleep far longer than any time limit of a test, so that the caller has to stop it. */
  readonly hang?: boolean;
}

export interface FakeAgents {
  /** The folder with the executables. A test uses it as its whole PATH. */
  readonly dir: string;
  calls(): readonly FakeAgentCall[];
  mode(mode: FakeAgentMode): void;
  dispose(): void;
}

// The fake `codex` keeps its entry as Codex 0.178.0 does on a scratch home: `add` writes a table at the end of
// `$CODEX_HOME/config.toml`, keeps the rest, and replaces an entry of the same name with no question. `get --json`
// exits 1 with a fixed line when there is none, and `remove` exits 0 also then. The other programs are not measured:
// they write `mcpServers` in their JSON file and replace an entry too, so a caller has to look first. Each fake
// refuses any other shape of argv with exit 2.
const SCRIPT = String.raw`const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const program = path.basename(__filename);
const argv = process.argv.slice(2);
const env = process.env;
const read = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return fallback; }
};
const variables = {};
for (const name of ['CODEX_HOME', 'QWEN_HOME', 'KIMI_CODE_HOME', 'PI_CODING_AGENT_DIR', 'GEMINI_CLI_HOME']) {
  if (env[name] !== undefined) variables[name] = env[name];
}
fs.appendFileSync(path.join(dir, 'calls.jsonl'),
  JSON.stringify({ program, argv, cwd: process.cwd(), internal: env.ARCHIVE_INTERNAL ?? null, variables }) + '\n');
const mode = read('mode.json', {});
const fail = (code, text) => { process.stderr.write(text + '\n'); process.exit(code); };
const text = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

function codex() {
  const file = path.join(env.CODEX_HOME ?? path.join(env.HOME, '.codex'), 'config.toml');
  const [group, verb, name] = argv;
  if (group !== 'mcp') fail(2, 'unknown command');
  const head = '[mcp_servers.' + (verb === 'add' ? argv[2] : name) + ']';
  const lines = text(file).split('\n');
  const start = lines.indexOf(head);
  let end = start + 1;
  while (start >= 0 && end < lines.length && !lines[end].startsWith('[')) end += 1;
  const rest = lines.slice(end);
  const without = start < 0 ? text(file) : [...lines.slice(0, start), ...(rest.length === 0 ? [''] : rest)].join('\n');
  if (verb === 'get' && argv.length === 4 && argv[3] === '--json') {
    if (mode.getFails) fail(2, 'Error: config.toml can not be read');
    if (start < 0) fail(1, "Error: No MCP server named '" + name + "' found.");
    const fields = Object.fromEntries(lines.slice(start + 1, end).filter(line => line.includes(' = ')).map(line => {
      const at = line.indexOf(' = ');
      return [line.slice(0, at), JSON.parse(line.slice(at + 3))];
    }));
    const transport = { type: 'stdio', command: fields.command, args: fields.args, env: null, env_vars: [], cwd: null };
    for (const key of ['env', 'env_vars', 'cwd']) if (key in fields) transport[key] = fields[key];
    const top = { name, enabled: true, disabled_reason: null, transport, enabled_tools: null, disabled_tools: null,
      startup_timeout_sec: null, tool_timeout_sec: null };
    for (const [key, value] of Object.entries(fields)) if (!(key in transport)) top[key] = value;
    process.stdout.write(JSON.stringify(top, null, 2) + '\n');
  } else if (verb === 'add') {
    const given = {};
    let at = 3;
    for (; argv[at] === '--env' && (argv[at + 1] ?? '').indexOf('=') > 0; at += 2) {
      const cut = argv[at + 1].indexOf('=');
      given[argv[at + 1].slice(0, cut)] = argv[at + 1].slice(cut + 1);
    }
    if (argv[at] !== '--' || argv.length < at + 2) fail(2, 'unexpected arguments');
    if (mode.addFails) fail(1, 'failed to add');
    const extra = Object.entries(mode.extra ?? {}).map(([key, value]) => key + ' = ' + JSON.stringify(value) + '\n').join('');
    const env = Object.keys(given).length === 0 ? '' : 'env = ' + JSON.stringify(given) + '\n';
    const kept = without === '' || without.endsWith('\n') ? without : without + '\n';
    write(file, kept + head + '\ncommand = ' + JSON.stringify(argv[at + 1]) + '\nargs = ' + JSON.stringify(argv.slice(at + 2)) + '\n' + env + extra);
  } else if (verb === 'remove' && argv.length === 3) {
    if (mode.removeFails) fail(1, 'failed to remove');
    if (start >= 0) write(file, without);
  } else {
    fail(2, 'unexpected arguments');
  }
}

function json() {
  const shapes = {
    pi: { file: () => path.join(env.PI_CODING_AGENT_DIR ?? path.join(env.HOME, '.pi', 'agent'), 'mcp.json'),
      add: ['mcp', 'add', 'archive', '--'], entry: rest => [rest[0], rest.slice(1)] },
    qwen: { file: () => path.join(env.QWEN_HOME ?? path.join(env.HOME, '.qwen'), 'settings.json'),
      add: ['mcp', 'add', 'archive'], entry: rest => [rest[0], rest.slice(2)], mark: 1 },
    gemini: { file: () => path.join(env.GEMINI_CLI_HOME || env.HOME, '.gemini', 'settings.json'),
      add: ['mcp', 'add', '-s', 'user', 'archive'], entry: rest => [rest[0], rest.slice(2)], mark: 1 },
  };
  const shape = shapes[program];
  const rest = argv.slice(shape.add.length);
  if (!shape.add.every((word, index) => argv[index] === word) || (shape.mark !== undefined && rest[shape.mark] !== '--')) {
    fail(2, 'unexpected arguments');
  }
  if (mode.addFails) fail(1, 'failed to add');
  const file = shape.file();
  const settings = text(file) === '' ? {} : JSON.parse(text(file));
  const [command, args] = shape.entry(rest);
  settings.mcpServers = { ...settings.mcpServers, archive: { command, args, ...mode.extra } };
  write(file, JSON.stringify(settings, null, 2) + '\n');
}

if (mode.hang) setTimeout(() => process.exit(0), 600000);
else if (program === 'codex') codex();
else json();
`;

/** Fakes of the named programs in their own folder. No test starts a real agent program. */
export function installFakeAgents(programs: readonly FakeProgram[]): FakeAgents {
  const dir = realpathSync(mkdtempSync(join(homedir(), 'fake-agents-')));
  for (const program of programs) {
    const executable = join(dir, program);
    writeFileSync(executable, `#!${process.execPath}\n${SCRIPT}`, { mode: 0o755 });
    chmodSync(executable, 0o755);
  }
  writeFileSync(join(dir, 'calls.jsonl'), '');
  return {
    dir,
    calls: () => readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(line => line !== '')
      .map(line => JSON.parse(line) as FakeAgentCall),
    mode: mode => writeFileSync(join(dir, 'mode.json'), JSON.stringify(mode)),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}
