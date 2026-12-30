#!/usr/bin/env node
// A fake `codex` command for the tests of the model child. It holds synthetic text only.
// A test copies this file into its own folder under the name `codex`, next to a `mode.json` file, as for the fake
// `claude`.
//
// mode.json: { "mode": <name>, "version": <text>, "status": <name>, "reply": <text>, "lines": [<text>],
//              "exit": <number>, "stay": <boolean>, "cut": <text> }
// `codex --version` prints `version` and writes `probe.json`. `codex login status` writes `status.json` and answers by
// `status`. Any other call writes `dump.json` first, then acts. The mode `valid` prints a good run with `reply` as the
// answer. The mode `script` prints `lines`, then stays alive with `stay`, else exits with `exit`. With `cut`, the
// output comes in two parts, split in the middle of the first `cut` text.
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(here, 'mode.json'), 'utf8'));
const argv = process.argv.slice(2);
const facts = { argv, env: { ...process.env }, cwd: process.cwd(), umask: process.umask(), pid: process.pid };

/** Stay alive until a signal ends the process. A guard ends a forgotten child. */
function hang() {
  setTimeout(() => process.exit(7), 20_000);
  setInterval(() => {}, 1_000);
}

const exitAfter = (stream, text, code) => stream.write(text, () => process.exit(code));

function probe() {
  writeFileSync(join(here, 'probe.json'), JSON.stringify(facts));
  exitAfter(process.stdout, `${config.version ?? 'codex-cli 0.180.0'}\n`, 0);
}

function status() {
  writeFileSync(join(here, 'status.json'), JSON.stringify(facts));
  switch (config.status ?? 'signed-in') {
    case 'signed-in':
      return exitAfter(process.stderr, 'Logged in using ChatGPT\n', 0);
    case 'signed-out':
      return exitAfter(process.stderr, 'Not logged in\n', 1);
    case 'signed-out-on-stdout':
      return exitAfter(process.stdout, 'Not logged in\n', 1);
    case 'other-words':
      return exitAfter(process.stderr, 'synthetic status failure\n', 1);
    case 'other-exit':
      return exitAfter(process.stderr, 'Not logged in\n', 2);
    case 'hang':
      return hang();
    default:
      return process.exit(9);
  }
}

function print(text, then) {
  const bytes = Buffer.from(text, 'utf8');
  if (config.cut === undefined) return process.stdout.write(bytes, then);
  const at = bytes.indexOf(Buffer.from(config.cut, 'utf8')) + 1;
  process.stdout.write(bytes.subarray(0, at), () => setTimeout(() => process.stdout.write(bytes.subarray(at), then), 100));
}

const goodRun = reply => [
  { type: 'thread.started', thread_id: 'synthetic' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: reply } },
  { type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 100, output_tokens: 30, reasoning_output_tokens: 10 } },
].map(event => JSON.stringify(event));

function run() {
  const stdin = readFileSync(0, 'utf8');
  const schema = argv[argv.indexOf('--output-schema') + 1];
  writeFileSync(join(here, 'dump.json'), JSON.stringify({
    ...facts, stdin, schema: readFileSync(schema, 'utf8'), schemaMode: statSync(schema).mode & 0o777,
  }));

  switch (config.mode) {
    case 'valid':
      print(goodRun(config.reply ?? '{"deltas":[]}').join('\n') + '\n', () => {});
      break;
    case 'script':
      print((config.lines ?? []).map(line => `${line}\n`).join(''), () => {
        if (config.stay) hang();
        else process.exitCode = config.exit ?? 0;
      });
      break;
    case 'slow':
      hang();
      break;
    default:
      process.exitCode = 9;
  }
}

if (argv[0] === '--version') probe();
else if (argv[0] === 'login' && argv[1] === 'status') status();
else run();
