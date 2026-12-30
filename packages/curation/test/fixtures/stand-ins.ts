import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { CLAUDE_CODE, CODEX_DRAFT, PI_DRAFT } from '../../src/core/runners.js';
import type { Runner } from '../../src/core/runners.js';

// Stand-ins for the model programs, on a search path of the test's own. Each start of a stand-in adds one line to a
// shared file, so a test can show that nothing else started. No real program is on that path.

/** Full rows from the drafts. The date is no record of a live test. */
export const CODEX_ROW: Runner = Object.freeze({ ...CODEX_DRAFT, liveTested: '2000-01-01' });
export const PI_ROW: Runner = Object.freeze({ ...PI_DRAFT, liveTested: '2000-01-01' });
export const TABLE: readonly Runner[] = Object.freeze([CLAUDE_CODE, CODEX_ROW, PI_ROW]);

export type ProgramName = 'claude' | 'codex' | 'pi';

export interface Behaviour {
  /** The sign-in answer. `odd` is an answer that says neither. The default is `in`. */
  readonly status?: 'in' | 'out' | 'odd';
  /** The output of `--version`. The default is a supported version. */
  readonly version?: string;
  /** The model call fails with this text on stdout, as `claude` does at a usage limit. */
  readonly fails?: string;
  /** A file that the sign-in answer writes first, for a change that lands while a program is asked. */
  readonly writes?: { readonly file: string; readonly text: string };
}

// CommonJS, so that the copy with no file extension runs as it is.
const SCRIPT = String.raw`const fs = require('node:fs');
const path = require('node:path');
const name = path.basename(__filename);
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'mode.json'), 'utf8'));
const argv = process.argv.slice(2);
fs.appendFileSync(config.log, JSON.stringify([name, ...argv]) + '\n');
fs.appendFileSync(config.log + '.env', JSON.stringify([name + ' ' + argv[0], process.env]) + '\n');
// A forgotten child ends by itself.
setTimeout(() => process.exit(7), 20000).unref();
const end = (stream, text, code) => stream.write(text, () => process.exit(code));
const status = config.status ?? 'in';
const versions = { claude: '2.1.358 (Claude Code)', codex: 'codex-cli 0.180.0', pi: '1.12.0' };

const write = () => { if (config.writes !== undefined) fs.writeFileSync(config.writes.file, config.writes.text); };

function authStatus() {
  write();
  if (status === 'in') return end(process.stdout, '{"loggedIn":true,"email":"synthetic-account@example.com"}\n', 0);
  if (status === 'out') return end(process.stdout, '{"loggedIn":false}\n', 1);
  return end(process.stdout, 'synthetic-account@example.com is unknown\n', 1);
}

function loginStatus() {
  if (status === 'in') return end(process.stderr, 'Logged in using ChatGPT\n', 0);
  return end(process.stderr, status === 'out' ? 'Not logged in\n' : 'synthetic status failure\n', 1);
}

function call() {
  fs.readFileSync(0, 'utf8');
  if (config.fails !== undefined) return end(process.stdout, config.fails, 1);
  const reply = '{"deltas":[]}';
  if (name === 'codex') {
    return end(process.stdout, [
      { type: 'thread.started', thread_id: 'synthetic' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: reply } },
      { type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 30 } },
    ].map(event => JSON.stringify(event) + '\n').join(''), 0);
  }
  const structured = argv.includes('--json-schema') ? { structured_output: JSON.parse(reply), num_turns: 2 } : { num_turns: 1 };
  return end(process.stdout, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: reply, ...structured }), 0);
}

if (argv[0] === '--version') end(process.stdout, (config.version ?? versions[name]) + '\n', 0);
else if (argv[0] === 'auth' && argv[1] === 'status') authStatus();
else if (argv[0] === 'login' && argv[1] === 'status') loginStatus();
else call();
`;

export interface StandIns {
  /** The search path value: the folder of each program that is there, after one empty folder. */
  path(): string;
  /** Put a program on the search path, or change how it behaves. */
  add(name: ProgramName, behaviour?: Behaviour): { readonly path: string };
  /** Take a program off the search path. */
  remove(name: ProgramName): void;
  /** The arguments of each start, in order, the program name first. */
  calls(): readonly (readonly string[])[];
  /** Each start as the program name and its first argument, such as `codex login`. */
  starts(): readonly string[];
  /** The environment of each start, in order, with the same name of the start. */
  environments(): readonly (readonly [string, Readonly<Record<string, string>>])[];
}

const privateFolder = (prefix: string): string => realpathSync(mkdtempSync(join(homedir(), prefix)));

export function standIns(...names: readonly ProgramName[]): StandIns {
  const root = privateFolder('stand-ins-');
  const log = join(root, 'starts.jsonl');
  const empty = privateFolder('stand-ins-empty-');
  const folders = new Map<ProgramName, string>();
  const add = (name: ProgramName, behaviour: Behaviour = {}): { readonly path: string } => {
    const dir = folders.get(name) ?? privateFolder(`stand-in-${name}-`);
    folders.set(name, dir);
    const path = join(dir, name);
    if (!existsSync(path)) {
      writeFileSync(path, `#!${process.execPath}\n${SCRIPT}`);
      chmodSync(path, 0o755);
    }
    writeFileSync(join(dir, 'mode.json'), JSON.stringify({ ...behaviour, log }));
    return { path };
  };
  for (const name of names) add(name);
  const lines = <T>(file: string): readonly T[] => (existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as T)
    : []);
  const calls = (): readonly (readonly string[])[] => lines<string[]>(log);
  return {
    path: () => [empty, ...folders.values()].join(delimiter),
    add,
    remove: name => {
      const dir = folders.get(name);
      if (dir === undefined) return;
      folders.delete(name);
      rmSync(dir, { recursive: true, force: true });
    },
    calls,
    starts: () => calls().map(([name, first]) => `${name} ${first}`),
    environments: () => lines<[string, Record<string, string>]>(`${log}.env`),
  };
}
