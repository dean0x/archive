#!/usr/bin/env node
// A fake `pi` command for the tests of the model child. It holds synthetic text only.
// A test copies this file into its own folder under the name `pi`, next to a `mode.json` file, as for the fake
// `claude`.
//
// mode.json: { "mode": <name>, "version": <text>, "reply": <text>, "lines": [<text>], "stay": <boolean> }
// `pi --version` prints `version` and writes `probe.json`. Any other call writes `dump.json` first, then acts. The
// mode `valid` prints a good run whose answer names the asked provider and model. The mode `script` prints `lines`,
// then stays alive with `stay`, else exits.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(here, 'mode.json'), 'utf8'));
const argv = process.argv.slice(2);
const facts = { argv, env: { ...process.env }, cwd: process.cwd(), umask: process.umask(), pid: process.pid };
const after = flag => argv[argv.indexOf(flag) + 1];

function probe() {
  writeFileSync(join(here, 'probe.json'), JSON.stringify(facts));
  process.stdout.write(`${config.version ?? '1.12.0'}\n`, () => process.exit(0));
}

function goodRun(stdin, reply) {
  const user = { role: 'user', content: [{ type: 'text', text: stdin }], timestamp: 0 };
  const assistant = {
    role: 'assistant', content: [{ type: 'thinking', thinking: 'synthetic' }, { type: 'text', text: reply }],
    provider: after('--provider'), model: after('--model'), stopReason: 'stop',
    usage: { input: 20, output: 30, cacheRead: 100, cacheWrite: 0, totalTokens: 150 },
  };
  return [
    { type: 'session', version: 3, id: 'synthetic' },
    { type: 'agent_start' },
    { type: 'turn_start' },
    { type: 'message_start', message: user },
    { type: 'message_end', message: user },
    { type: 'message_end', message: assistant },
    { type: 'turn_end', message: assistant, toolResults: [] },
    { type: 'agent_end', messages: [user, assistant] },
  ].map(event => JSON.stringify(event));
}

function run() {
  const stdin = readFileSync(0, 'utf8');
  writeFileSync(join(here, 'dump.json'), JSON.stringify({ ...facts, stdin }));
  const print = (lines, then) => process.stdout.write(lines.map(line => `${line}\n`).join(''), then);

  switch (config.mode) {
    case 'valid':
      print(goodRun(stdin, config.reply ?? '{"deltas":[]}'), () => {});
      break;
    case 'script':
      print(config.lines ?? [], () => {
        if (!config.stay) return;
        setTimeout(() => process.exit(7), 20_000);
        setInterval(() => {}, 1_000);
      });
      break;
    default:
      process.exitCode = 9;
  }
}

if (argv[0] === '--version') probe();
else run();
