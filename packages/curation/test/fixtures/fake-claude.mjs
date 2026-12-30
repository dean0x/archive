#!/usr/bin/env node
// A fake `claude` command for the tests of the model child. It holds synthetic text only.
// A test copies this file into its own folder under the name `claude`, next to a `mode.json` file. The folder holds
// the mode, so no environment variable is needed: the child environment drops them.
//
// mode.json: { "mode": <name>, "version": <text>, "reply": <text>, "text": <text>, "target": <path> }
// A call with `--json-schema` gets the reply as an object in `structured_output` too, as Claude Code does. `text`
// stands for the model text beside that object.
// `claude --version` prints `version` and writes `probe.json`. The version `fail` exits with a failure code and the
// version `hang` stays alive until a signal ends it. Any other call writes `dump.json` first, then acts.
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(here, 'mode.json'), 'utf8'));
const argv = process.argv.slice(2);
const facts = { argv, env: { ...process.env }, cwd: process.cwd(), umask: process.umask(), pid: process.pid };

function envelope(fields) {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, ...fields });
}

/** Stay alive until a signal ends the process. A guard ends a forgotten child. */
function hang() {
  setTimeout(() => process.exit(7), 20_000);
  setInterval(() => {}, 1_000);
}

function probe() {
  writeFileSync(join(here, 'probe.json'), JSON.stringify(facts));
  if (config.version === 'fail') process.exit(3);
  if (config.version === 'hang') return hang();
  process.stdout.write(`${config.version ?? '2.1.300 (Claude Code)'}\n`, () => process.exit(0));
}

function run() {
  const stdin = readFileSync(0, 'utf8');
  writeFileSync(join(here, 'dump.json'), JSON.stringify({
    ...facts, stdin, cwdEntries: readdirSync(process.cwd()), cwdMode: statSync(process.cwd()).mode & 0o777,
  }));

  switch (config.mode) {
    case 'valid': {
      const reply = config.reply ?? '{"deltas":[]}';
      process.stdout.write(envelope(argv.includes('--json-schema')
        ? { stop_reason: 'tool_use', num_turns: 2, result: config.text ?? reply, structured_output: JSON.parse(reply) }
        : { result: reply }));
      break;
    }
    case 'retries':
      process.stdout.write(envelope({ is_error: true, subtype: 'error_max_structured_output_retries' }));
      process.exitCode = 1;
      break;
    case 'invalid-json':
      process.stdout.write('this is not json');
      break;
    case 'oversize':
      process.stdout.write('x'.repeat(70_000));
      hang();
      break;
    case 'exact-cap':
      process.stdout.write('x'.repeat(65_536));
      break;
    case 'slow':
      hang();
      break;
    case 'stubborn':
      process.on('SIGTERM', () => writeFileSync(join(here, 'term-seen'), '1'));
      hang();
      break;
    case 'sign-out':
      process.stdout.write('Invalid API key - Please run /login synthetic-marker');
      process.exitCode = 1;
      break;
    case 'sign-out-envelope':
      // A signed-out answer in the envelope, as Claude Code gives it, with the counts of `config.usage`.
      process.stdout.write(envelope({ is_error: true, result: 'Not logged in · Please run /login', usage: config.usage }));
      process.exitCode = 1;
      break;
    case 'usage-limit':
      process.stdout.write('Claude usage limit reached synthetic-marker');
      process.exitCode = 1;
      break;
    case 'max-turns':
      process.stdout.write(envelope({ is_error: true, subtype: 'error_max_turns' }));
      process.exitCode = 1;
      break;
    case 'error-envelope':
      process.stdout.write(envelope({ is_error: true, subtype: 'error_during_execution', result: 'synthetic-marker failure' }));
      process.exitCode = 1;
      break;
    case 'refusal':
      process.stdout.write(envelope({ stop_reason: 'refusal', result: '' }));
      break;
    case 'litter':
      writeFileSync(join(process.cwd(), 'left.txt'), 'synthetic');
      mkdirSync(join(process.cwd(), 'sub'));
      writeFileSync(join(process.cwd(), 'sub', 'left.txt'), 'synthetic');
      symlinkSync(config.target, join(process.cwd(), 'link'));
      process.stdout.write(envelope({ result: '{"deltas":[]}' }));
      break;
    case 'deep':
      mkdirSync(join(process.cwd(), ...Array.from({ length: 10 }, () => 'd')), { recursive: true });
      process.stdout.write(envelope({ result: '{"deltas":[]}' }));
      break;
    default:
      process.exitCode = 9;
  }
}

if (argv[0] === '--version') probe();
else run();
