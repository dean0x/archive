import { rmSync } from 'node:fs';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureSession, eventsFileText, storedEvents, storedFile } from '../../../tests/helpers/session-capture.js';
import {
  appendSourceFile, assistantEntry, jsonl, resultEntry, sourceFolder, toolUse, userEntry, writeSourceFile,
} from '../../../tests/helpers/transcript.js';
import { checkActiveProject } from '../src/project.js';
import { MAX_TASKS, createLateOutput, createRunningSessions } from '../src/redact/late-output.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { repairAtStart } from '../src/store/repair.js';

const CONTENT = ['opaque-', 'marker-', '78'].join('');
const started = (id: string) =>
  `Command running in background with ID: ${id}. Output is being written to: /tmp/claude-1/x/tasks/${id}.output. You will be notified.`;
const HIT = 'b1hit0001';
const CLEAN = 'b2cleaned';

describe('the judgement of a call for the output of a background command', () => {
  function known() {
    const late = createLateOutput({});
    late.learn(started(HIT), undefined, true);
    late.learn(started(CLEAN), undefined, false);
    return late;
  }
  const judge = (name: string, input: unknown) => known().isDropped(name, JSON.stringify(input));

  it.each([
    ['BashOutput', { bash_id: HIT }], ['TaskOutput', { task_id: HIT, block: true }],
    ['Read', { file_path: `/tmp/claude-1/x/tasks/${HIT}.output` }], ['Bash', { command: `cd /tmp/x && tail -n 5 ${HIT}.output` }],
    ['Bash', { command: `D=/tmp/x; cat "$D/${HIT}.output"` }], ['Grep', { pattern: 'a', path: `/tmp/claude-1/x/tasks/${HIT}.output` }],
    ['mcp__files__open', { uri: `file:///tmp/claude-1/x/tasks/${HIT}.output` }],
  ])('drops %s %j of a command that is a hit', (name, input) => {
    expect(judge(name, input)).toBe(true);
  });

  it.each([
    ['BashOutput', { bash_id: 'b3unknown' }], ['BashOutput', {}], ['TaskOutput', { task_id: 7 }],
    ['Read', { file_path: '/tmp/claude-1/x/tasks/b3unknown.output' }], ['Bash', { command: 'cat /tmp/claude-1/x/tasks/./b3unknown.output' }],
    ['Bash', { command: 'cat /tmp/claude-1/x/tasks/*.output' }], ['Bash', { command: 'cat /tmp/claude-1/x/tasks/b3*' }],
    ['Bash', { command: 'cd /tmp/x && cat b3unknown.output' }], ['Bash', { command: 'for i in a b; do cat /x/tasks/$i.output; done' }],
    ['Bash', { command: `cat /x/tasks/${CLEAN}.output /x/tasks/b3unknown.output` }],
    ['Bash', { command: 'cd /tmp/claude-1/x/tasks && cat *.output' }], ['Bash', { command: 'cat "/tmp/claude-1/x/tasks"/b3*' }],
    ['Bash', { command: 'grep -r KEY /tmp/claude-1/x/tasks/' }], ['Grep', { pattern: 'a', path: '/tmp/claude/x/tasks', glob: '*.output' }],
    ['Bash', { command: 'cat \\\nb3unknown.output' }],
  ])('drops %s %j, because the command is not known', (name, input) => {
    expect(judge(name, input)).toBe(true);
  });

  it.each([
    ['BashOutput', { bash_id: CLEAN }], ['TaskOutput', { task_id: CLEAN, block: true }],
    ['Read', { file_path: `/tmp/claude-1/x/tasks/${CLEAN}.output` }], ['Bash', { command: `tail -n 5 /tmp/claude-1/x/tasks/${CLEAN}.output` }],
    ['Bash', { command: 'npm test' }], ['Bash', { command: 'ls src/tasks/*.ts && cat build.output terraform.output' }],
    ['Bash', { command: 'cat results01.output; ls .claude/tasks/*.md; cat /work/claude-app/src/tasks/*.ts' }],
    ['Read', { file_path: '/work/src/tasks/build.output' }], ['TaskStop', { task_id: 'b3unknown' }], ['Read', { file_path: '/work/src/tasks/list.ts' }], ['Agent', { prompt: 'Read tasks/plan.md' }],
  ])('keeps %s %j', (name, input) => {
    expect(judge(name, input)).toBe(false);
  });

  it('drops a call that has no text to judge', () => {
    expect(known().isDropped('Bash', undefined)).toBe(true);
  });

  it.each([
    ['Command was moved to the background (ID: b4task001) so that a message can reach you.', undefined],
    ['Command did not complete within its 120s timeout and was moved to the background (ID: b4task001). Output', undefined],
    ['Monitor started (task b4task001, expires in 15m unless the source ends first).', undefined],
    ['Async agent launched successfully. (Internal metadata.)\nagentId: b4task001 (internal ID)', undefined],
    ['first lines of the output', 'b4task001'],
    ['first lines\n\nCommand did not complete within its 120s timeout and was moved to the background (ID: b4task001). Output', undefined],
    ['first lines\nCommand was moved to the background (ID: b4task001).\nSession cwd remains /work; more text', undefined],
  ])('learns the task of the result %j', (text, id) => {
    for (const hit of [true, false]) {
      const late = createLateOutput({});
      late.learn(text, id, hit);
      expect(late.snapshot()).toEqual({ 'task:b4task001': hit });
    }
  });

  it.each([true, false])('does not take an id that stands inside a text, where the hit is %s', hit => {
    const late = createLateOutput({});
    late.learn(`notes\n${started('b4task001')}\nmore notes`, undefined, hit);
    expect(late.snapshot()).toEqual({});
    expect(late.isDropped('BashOutput', '{"bash_id":"b4task001"}')).toBe(true);
  });

  it('keeps a hit when a later clean result has the same id', () => {
    const late = known();
    late.learn(started(HIT), HIT, false);
    expect(late.isDropped('BashOutput', JSON.stringify({ bash_id: HIT }))).toBe(true);
  });

  it('keeps the hits and the newest other tasks at the bound, and drops the output of a task that it forgot', () => {
    const late = createLateOutput({});
    late.learn(started(HIT), undefined, true);
    for (let n = 0; n < MAX_TASKS; n += 1) late.learn('', `b5n${n}`, false);
    const stored = late.snapshot();
    expect(Object.keys(stored)).toHaveLength(MAX_TASKS);
    const next = createLateOutput(stored);
    const dropped = (id: string) => next.isDropped('BashOutput', JSON.stringify({ bash_id: id }));
    expect([dropped(HIT), dropped('b5n0'), dropped(`b5n${MAX_TASKS - 1}`)]).toEqual([true, true, false]);
  });
});

describe('the running sessions of a Codex command', () => {
  const header = (id: number) => `Process running with session ID ${id}\nOutput:\n`;
  const poll = (id: number) => JSON.stringify({ session_id: id, chars: '' });

  it('keeps the hits and the newest other sessions at the bound, and drops the output of one that it forgot', () => {
    const running = createRunningSessions('codex', {});
    running.learn(header(1), true);
    for (let n = 0; n < MAX_TASKS; n += 1) running.learn(header(100 + n), false);
    const stored = running.snapshot();
    expect(Object.keys(stored)).toHaveLength(MAX_TASKS);
    const next = createRunningSessions('codex', stored);
    const dropped = (id: number) => next.drops('write_stdin', poll(id), false);
    expect([dropped(1), dropped(100), dropped(99 + MAX_TASKS)]).toEqual([true, true, false]);
  });

  it('judges no call and keeps no session of an agent with no such tool', () => {
    const running = createRunningSessions('pi', {});
    running.learn(header(1), true);

    expect([running.drops('write_stdin', poll(2), false), running.snapshot()]).toEqual([false, {}]);
  });

  const drops = (tool: string, input: string, agent = 'codex'): boolean =>
    createRunningSessions(agent, {}).drops(tool, input, false);

  it.each([
    ['takes a stored value', 'text(load("a"))'],
    ['takes a stored value, with space before the bracket', 'const saved = load ("a");\ntext(saved)'],
    ['calls the tool of a running session', 'const r = await tools.write_stdin({session_id: 7});\ntext(r.output)'],
    ['names that tool in brackets', 'text(await tools["write_stdin"]({session_id: 7}))'],
  ])('drops the result of a script that %s', (_name, script) => {
    expect([drops('exec', script), drops('functions.exec', script)]).toEqual([true, true]);
  });

  it('keeps the result of another script, of another tool and of another agent', () => {
    const command = 'const r = await tools.exec_command({cmd: "cat src/preload.ts"});\npreload(r); store("a", r.output)';

    expect([
      drops('exec', command), drops('exec_command', JSON.stringify({ cmd: 'grep "load(" src' })),
      drops('exec', 'text(load("a"))', 'pi'),
    ]).toEqual([false, false, false]);
  });
});

describe('a call that names a file in which an agent saves output', () => {
  const uuid = '3aef7b29-3ff2-4573-9f98-47a55169da02';
  const hash = 'ab'.repeat(32);
  const kimi = '/invented/.kimi-code/sessions/wd_work_6eda004cb6f1/session_1';
  const qwen = `/invented/.qwen/tmp/${hash}`;
  const gemini = '/invented/.gemini/tmp/work';
  const drops = (agent: string, input: unknown): boolean => createRunningSessions(agent, {}).drops('a_tool', input, false);
  const cat = (path: string) => ({ command: `cat ${path}` });

  it.each([
    ['pi', cat('/invented/T/pi-bash-0123456789abcdef.log')],
    ['pi', { path: '/invented/T/pi-powershell-0123456789abcdef.log' }],
    ['pi', { path: '/invented/T/pi-mcp-0123456789abcdef.json' }],
    ['pi', { path: '/invented/T/pi-codemode-0123456789abcdef.txt' }],
    ['pi', cat('"$TMPDIR"/pi-bash-*.log')],
    ['pi', cat('/invented/T/pi-*')],
    ['kimi-code', { path: `${kimi}/agents/main/tasks/bash-ab12cd34/output.log` }],
    ['kimi-code', { path: `${kimi}/tasks/bash-ab12cd34/output.log` }],
    ['kimi-code', cat('tasks/bash-ab12cd34/output.log')],
    ['kimi-code', cat('tasks/*/output.log')],
    ['kimi-code', { path: `${kimi}/agents/main/tool-results/Bash-call_1-${uuid}.txt` }],
    ['kimi-code', cat(`tool-results/Bash-call_1-${uuid}.txt`)],
    ['kimi-code', { pattern: 'SHOP', path: `${kimi}/agents/agent-0/tool-results` }],
    ['kimi-code', cat('/invented/.kimi-code/sessions/*/*/agents/*/tool-results/*')],
    ['kimi-code', cat('/tmp/kimi-code/task-output/bash-ab12cd34.log')],
    ['qwen-code', { file_path: `${qwen}/background-shells/s1/shell-bg_1a2b3c4d.output` }],
    ['qwen-code', cat('shell-bg_1a2b3c4d.output')],
    ['qwen-code', cat('shell-bg_*')],
    ['qwen-code', { file_path: `${qwen}/run_shell_command_0123456789ab.output` }],
    ['qwen-code', cat('mcp__desk__open_0123456789ab.output')],
    ['qwen-code', cat('*.output')],
    ['qwen-code', { file_path: `${qwen}/tool-results/call_1.txt` }],
    ['qwen-code', cat(`${qwen}/*`)],
    ['qwen-code', { command: `cd ${qwen} && cat tool-results/call_1.txt` }],
    ['gemini-cli', { file_path: `${gemini}/tool-outputs/session-${uuid}/run_shell_command_1.txt` }],
    ['gemini-cli', cat(`tool-outputs/session-${uuid}/run_shell_command_1.txt`)],
    ['gemini-cli', { pattern: 'SHOP', dir_path: `${gemini}/tool-outputs` }],
    ['gemini-cli', { file_path: '/invented/.gemini/tmp/background-processes/background-4711.log' }],
    ['gemini-cli', cat('background-processes/background-4711.log')],
    ['gemini-cli', cat('background-processes/background-*.log')],
    // The session files, which the program tells its model to read: they hold each output.
    ['kimi-code', { path: `${kimi}/agents/main/wire.jsonl` }],
    ['kimi-code', cat('wire.jsonl')],
    ['kimi-code', { pattern: 'SHOP', path: `${kimi}/agents/agent-0` }],
    ['kimi-code', { pattern: 'SHOP', path: kimi, glob: '*.jsonl' }],
    ['kimi-code', cat('agents/*/*.jsonl')],
    ['kimi-code', { command: 'grep -r SHOP /invented/.kimi-code/sessions' }],
    ['qwen-code', { pattern: 'SHOP', path: '/invented/.qwen/projects/-invented-work/chats', glob: `${uuid}.jsonl` }],
    ['qwen-code', { pattern: 'SHOP', path: '/data/qwen/projects/-invented-work/chats' }],
    ['qwen-code', { file_path: `/invented/.qwen/projects/-invented-work/subagents/${uuid}/agent-a1.jsonl` }],
    ['qwen-code', { command: 'grep -r SHOP ~/.qwen/projects' }],
    ['gemini-cli', { file_path: `${gemini}/chats/session-2026-12-30T09-00-6f3fa78d.jsonl` }],
    ['gemini-cli', cat('session-2026-12-30T09-00-6f3fa78d.jsonl')],
    ['gemini-cli', { pattern: 'SHOP', dir_path: gemini }],
    ['gemini-cli', cat('/invented/.gemini/tmp/*/chats/*')],
    // Each text of an input is judged, at any depth.
    ['pi', { steps: [{ run: ['cat', '/invented/T/pi-bash-0123456789abcdef.log'] }] }],
    ['pi', JSON.stringify(cat('/invented/T/pi-bash-0123456789abcdef.log'))],
  ])('drops its result for %s: %j', (agent, input) => {
    expect(drops(agent, input)).toBe(true);
  });

  const projectFiles = [
    'docs/tasks/one/output.log.md', 'src/tool-outputs.ts', 'src/tool-results.ts', 'docs/tool-outputs/session-notes.md',
    'src/agents/planner/tasks/index.ts', 'src/sessions/api/v1/tasks/list.ts', 'test/pi-mcp-server.ts',
    'src/background-processes.ts', 'logs/build.log', 'docs/tool-results/summary.txt', 'out/report.output.md', 'tmp/notes.txt',
    'src/agents/**/*.ts', 'src/sessions/wire.ts', 'docs/wire.jsonl.md', 'docs/chats/notes.md', 'src/projects/chats/index.ts',
    'data/agents/list.jsonl',
  ];

  it.each(['pi', 'kimi-code', 'qwen-code', 'gemini-cli'])('keeps the result of a project file with a similar name for %s', agent => {
    expect(projectFiles.filter(path => drops(agent, cat(path)) || drops(agent, { path }))).toEqual([]);
  });

  it.each([
    ['kimi-code', `/invented/.kimi-code/sessions/${'**/'.repeat(26)}notes`],
    ['kimi-code', `agents/a/${'*'.repeat(60_000)}`],
    ['kimi-code', `tasks/${'*'.repeat(60_000)}`],
    ['qwen-code', '*'.repeat(60_000)],
    ['gemini-cli', `background-processes/background-${'*'.repeat(60_000)}`],
  ])('judges a word with many glob marks in a short time for %s (case %#)', (agent, path) => {
    const start = performance.now();
    expect(drops(agent, { path })).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it.each([
    // A glob for the database of Crush, in a data folder with any name.
    cat('data/crush.*'),
    { command: 'sqlite3 data/crush.* "select parts from messages"' },
    cat('crush*'),
    cat('/invented/state/crush.d?'),
    cat('state/crush.{db,db-wal}'),
    // A long output that Crush saved: in the data folder, or in the temporary folder.
    { file_path: '/invented/state/shell-output/output-2843109876.log' },
    cat('/invented/T/output-2843109876.log'),
    cat('output-17.log'),
    cat('"$TMPDIR"/output-*.log'),
    cat('state/shell-output/*'),
    { pattern: 'SHOP', path: '/invented/state/shell-output' },
  ])('drops the result of a call that names a saved file of Crush: %j', input => {
    expect(drops('crush', input)).toBe(true);
  });

  it('keeps the result of a project file with a name like a saved file of Crush', () => {
    const files = [
      'src/crush.ts', 'docs/crush.md', 'internal/crushed/*.go', 'crush/src/index.ts', 'src/shell-output.ts',
      'src/shell-output/index.ts', 'logs/output-old.log', 'logs/build-output-12.log', 'out/output-12.logs/a.txt',
      'output.log',
    ];

    expect(files.filter(path => drops('crush', cat(path)) || drops('crush', { path }))).toEqual([]);
  });

  it.each([`crush.${'*'.repeat(60_000)}`, 'crush*/'.repeat(10_000), `output-${'1'.repeat(60_000)}`])(
    'judges a long word in a short time for Crush (case %#)', path => {
      const start = performance.now();
      drops('crush', { path });
      expect(performance.now() - start).toBeLessThan(500);
    });

  it('judges no such name for another agent', () => {
    expect([drops('codex', cat('/invented/T/pi-bash-0123456789abcdef.log')), drops('opencode', cat('shell-bg_1a2b3c4d.output'))])
      .toEqual([false, false]);
  });

  it.each([
    cat('/invented/data/tool-output/prj_1/sh_0123456789abQwErTyUiOpAsDf.out'),
    cat('sh_0123456789abQwErTyUiOpAsDf.out'),
    cat('tool-output/prj_1/*'),
    { path: '/invented/data/tool-output/tool_0123456789abQwErTyUiOpAsDf' },
    cat('/tmp/opencode-shell-prj_1/sh_*.out'),
    { pattern: 'SHOP', path: '/tmp/opencode-shell-prj_1' },
    { path: 'C:\\Users\\u\\AppData\\Local\\Temp\\opencode-shell\\sh_0123456789ab.out' },
    cat('/invented/.cache/opencode/shell/0123.out'),
    cat(`/invented/.local/share/opencode/blobs/${hash}`),
    cat(`blobs/${hash}`),
  ])('drops the result of a call that names a saved file of OpenCode: %j', input => {
    expect(drops('opencode', input)).toBe(true);
  });

  it('keeps the result of a project file with a name like a saved file of OpenCode', () => {
    const files = [
      'src/tool-output.ts', 'src/tool-output/index.ts', 'src/shell/sh_helpers.ts', 'test/blobs/sample.txt',
      'docs/opencode-shell.md', 'packages/opencode-shell/src/run.ts', 'scripts/sh_0123.output.md', 'src/blobs/store.ts',
    ];

    expect(files.filter(path => drops('opencode', cat(path)) || drops('opencode', { path }))).toEqual([]);
  });

  it('drops the result of each OpenCode tool that brings the text of a subagent or of another session', () => {
    const dropped = (name: string): boolean => createRunningSessions('opencode', {}).drops(name, '{}', false);
    const unbound = [
      'task', 'subagent', 'opencode_session_read', 'opencode_session_search', 'opencode_artifact_read',
      'opencode_read_mcp_resource',
    ];
    const bound = ['read', 'shell', 'grep', 'execute', 'opencode_list_mcp_resources'];

    expect([unbound.filter(name => !dropped(name)), bound.filter(dropped)]).toEqual([[], []]);
  });

  it('drops the result of each Goose tool that brings the text of a subagent or of another session', () => {
    const dropped = (name: string): boolean => createRunningSessions('goose', {}).drops(name, '{}', false);
    const unbound = [
      'delegate', 'summon__delegate', 'chatrecall', 'chatrecall__chatrecall', 'manage_schedule',
      'scheduler__manage_schedule',
    ];
    const bound = ['shell', 'developer__shell', 'load', 'chatrecall_notes', 'delegated__list'];

    expect([unbound.filter(name => !dropped(name)), bound.filter(dropped)]).toEqual([[], []]);
  });

  it('drops the result of each Cline tool that brings the text of a helper, of a team or of another session', () => {
    const dropped = (name: string): boolean => createRunningSessions('cline', {}).drops(name, '{}', false);
    const unbound = [
      'spawn_agent', 'subagent_reviewer', 'ux_verifier', 'team_run_task', 'team_read_outcome', 'archive__search',
      'archive__show',
    ];
    const bound = ['read_files', 'run_commands', 'editor', 'spawn_agents_notes', 'archive__list', 'my_team_tool'];

    expect([unbound.filter(name => !dropped(name)), bound.filter(dropped)]).toEqual([[], []]);
  });

  it.each([
    'cat /invented/T/cline-command-Ab12Cd/output.log', 'cat /invented/T/cline-command-Ab12Cd/active-command.json',
    'cat /invented/T/cline-command-*/output.log', 'cat /invented/T/cline-c*/output.log',
    'grep -r gate ~/.cline', 'grep -r gate ~/.cline/*', 'grep -r gate /invented/.cline/data',
    'grep -r gate /invented/.cline/data/*', 'ls .cline/data/sessions/1_a', 'cat .cline/data/db/x', 'cat .cline/data/tasks/1/x',
    'cat 1_a/1_a.messages.json', 'cat /invented/*.messages.json', 'cat x.messages.*', 'cat 1_a.compaction.json',
    'sqlite3 sessions.db .dump', 'strings sessions.db-wal', 'sqlite3 /invented/session-search.db .dump',
    'cat /invented/sessions.index.json', 'ls $CLINE_DIR', 'ls "${CLINE_DATA_DIR}"/x', 'ls $CLINE_SESSION_DATA_DIR',
    'ls $CLINE_DB_DATA_DIR', 'cline history', 'npx -y cline history export 1_a', 'cline@latest history --json',
    '/usr/local/bin/cline --config /invented history',
  ])('drops the result of the Cline command %j', command => {
    expect(createRunningSessions('cline', {}).drops('run_commands', { commands: [command] }, false)).toBe(true);
  });

  it.each([
    'ls .clinerules', 'cat .cline/skills/a/SKILL.md', 'cat _locales/en/messages.json', 'cat src/sessions.db.md',
    'cat output.log', 'cline --version; echo history', 'git log -- cline.md', 'cat docs/cline-notes/a.md',
    'export CLINE_DIR=/invented', 'echo $CLINE_DIRECTION',
  ])('keeps the result of the command %j for Cline', command => {
    expect(createRunningSessions('cline', {}).drops('run_commands', { commands: [command] }, false)).toBe(false);
  });

  it('judges a long input of Cline in a short time', () => {
    const inputs = ['cline ', '.cline/', 'cline-', 'a.messages.', '$cline_', '*'].map(word => word.repeat(200_000));
    const start = performance.now();

    for (const input of inputs) createRunningSessions('cline', {}).drops('run_commands', { commands: [input] }, false);

    expect(performance.now() - start).toBeLessThan(5_000);
  });

  const gooseScript = (code: string, tool = 'execute_typescript'): boolean =>
    createRunningSessions('goose', {}).drops(tool, { code }, false);

  it.each([
    ['searches other sessions', 'return await Chatrecall.chatrecall({ query: "a" })'],
    ['reads the sessions of a schedule', 'return await scheduler.manageSchedule({ action: "sessions" })'],
    ['reads a schedule by its whole name', 'return await tools.call("scheduler__manage_schedule", {})'],
    ['starts a subagent', 'return await summon__delegate({ instructions: "Go" })'],
    ['starts a subagent in capitals', 'return await Summon.Delegate({ instructions: "Go" })'],
    ['takes a tool by a value', 'return await tools.call(name, {})'],
    ['makes the name of a tool', 'return await tools.call("chat" + "x", {})'],
    ['takes a tool in brackets', 'return await tools["developer__shell"]({ command: "ls" })'],
    ['gives the list of the tools another name', 'const t = tools;\nreturn await t.call("developer__shell", {})'],
    ['calls the call of the tools in another way', 'return await tools.call.apply(null, ["developer__shell"])'],
  ])('drops the result of a Goose script that %s', (_name, code) => {
    expect(gooseScript(code)).toBe(true);
  });

  it.each([
    ['calls a tool by its whole name', 'return await tools.call("developer__shell", { command: "npm test" })'],
    ['calls a tool by its whole name in a template', 'return await tools.call(`developer__shell`)'],
    ['calls a tool', 'const r = await tools.shell({ command: "npm test" });\nreturn r'],
    ['reads a file with such a word in its path', 'return await developer__shell({ command: "ls src/tools/a.ts" })'],
    ['uses no tool', 'return 1 + 1'],
  ])('keeps the result of a Goose script that %s', (_name, code) => {
    expect(gooseScript(code)).toBe(false);
  });

  it.each([
    'execute', 'execute_code', 'execute_javascript', 'execute_typescript', 'code_execution__execute_typescript',
  ])('judges the script of the Goose tool %s', tool => {
    expect(gooseScript('return await tools["a"]()', tool)).toBe(true);
  });

  const script = (code: string): boolean => createRunningSessions('opencode', {}).drops('execute', { code }, false);

  it.each([
    ['starts a subagent', 'return await agent("Read the settings")'],
    ['starts a subagent of more turns', 'const w = await agent.start({ label: "a" });\nreturn await w.ask("Go")'],
    ['gives the subagent another name', 'const run = agent;\nreturn await run("Go")'],
    ['calls the subagent tool', 'return await tools.subagent({ prompt: "Go" })'],
    ['calls the subagent tool of 1.x', 'return await tools.task({ prompt: "Go" })'],
    ['calls the subagent tool of 1.x in brackets', 'return await tools["task"]({ prompt: "Go" })'],
    ['reads another session', 'return await tools.opencode.session.read({ id: "a" })'],
    ['reads another session in brackets', 'return await tools["opencode"]["session"].read({ id: "a" })'],
    ['takes the session tools out of the list', 'const { opencode: o } = tools;\nreturn await o.session.read({})'],
    ['gives the list of the tools another name', 'const t = tools;\nreturn await t["open" + "code"].session.read({})'],
    ['makes the name of a tool', 'return await tools["sub" + "agent"]({ prompt: "Go" })'],
    ['makes the name of a tool from a value', 'return await tools[`${a}agent`]({ prompt: "Go" })'],
  ])('drops the result of an OpenCode script that %s', (_name, code) => {
    expect(script(code)).toBe(true);
  });

  it.each([
    ['calls a tool', 'const r = await tools.shell({ command: "npm test" });\nreturn r.output'],
    ['calls a tool in brackets', 'return await tools["my-server"].find({ query: "a" })'],
    ['reads files with such words in their path', 'return await tools.read({ path: "src/tools/agent/opencode/session.ts" })'],
    ['has a longer word', 'const agents = 2;\nconst tasks = [];\nreturn await tools.taskboard.list({ agents, tasks })'],
  ])('keeps the result of an OpenCode script that %s', (_name, code) => {
    expect(script(code)).toBe(false);
  });
});

describe('a call that prints the sessions of the program of the agent', () => {
  const drops = (agent: string, command: unknown): boolean =>
    createRunningSessions(agent, {}).drops('shell', { command }, false);

  it.each([
    'opencode export ses_9', 'opencode db "select data from part"', 'opencode session export ses_9',
    'npx -y opencode-ai export ses_9', 'bunx opencode-ai@1.2 session list', '/usr/local/bin/opencode export ses_9',
    'C:\\Tools\\opencode.exe export ses_9', '"/invented/My Apps/opencode" export ses_9',
    'cd /invented && OpenCode --log-level debug export ses_9', 'opencode \\\n  export ses_9', ['opencode', 'export', 'ses_9'],
    'sqlite3 "$OPENCODE_DB" .dump', 'sqlite3 ${OPENCODE_DB} .dump',
  ])('drops the result of the OpenCode command %j', command => {
    expect(drops('opencode', command)).toBe(true);
  });

  it.each([
    'goose session export --session-id 20261228_4', 'goose sessions list', 'goose schedule sessions --schedule-id a',
    'goose chatrecall gate', '~/.local/bin/goose session list', 'goose.exe session list', ['goose', 'session', 'list'],
    'sqlite3 /invented/goose-root/data/sessions/sessions.db .dump', 'sqlite3 sessions.db .dump',
    'strings /invented/sessions.db-wal', 'strings /invented/sessions.db-shm', 'strings data/sessions/*.db',
    'strings data/sessions/sessions.db*', 'grep -r gate /invented/data/sessions/*', 'grep -r gate ~/.local/share/goose',
    'grep -r gate ~/.local/share/goose/*', 'ls $GOOSE_PATH_ROOT/data', 'cat "${GOOSE_PATH_ROOT}"/data/a',
  ])('drops the result of the Goose command %j', command => {
    expect(drops('goose', command)).toBe(true);
  });

  it.each([
    'ls packages/opencode/src', 'git log -- goose.md', 'cat docs/goose/install.md', 'cd /invented/opencode && npm test',
    'opencode --version; echo session', 'goose --version | grep session', 'opencode --version\necho export',
    'goose --help\nls sessions', 'opencode run --session ses_1 "Go"', `goose run ${'a '.repeat(101)}session`,
    'cat src/sessions/*.ts', 'cat src/sessions.db.md', 'export GOOSE_PATH_ROOT=/invented', 'ls ~/.local/share/goose-notes',
  ])('keeps the result of the command %j', command => {
    expect([drops('goose', command), drops('opencode', command)]).toEqual([false, false]);
  });

  it('judges only the program of the agent, in a script too', () => {
    const code = 'return await tools.shell({ command: "opencode export ses_9" })';
    const script = createRunningSessions('opencode', {}).drops('execute', { code }, false);

    expect([script, drops('goose', 'opencode export ses_9'), drops('opencode', 'goose session list'), drops('pi', 'goose session list')])
      .toEqual([true, false, false, false]);
  });

  it.each(['opencode', 'goose'])('judges a long input of the word %s in a short time', program => {
    const command = `${program} `.repeat(Math.ceil(1_000_000 / (program.length + 1)));
    const start = performance.now();

    expect(drops(program, command)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe('a later script of a session with a script whose result is dropped', () => {
  const tools = { opencode: 'execute', goose: 'execute_typescript' } as const;
  const later = { code: 'return kept' };

  it.each<readonly ['opencode' | 'goose', string, string, boolean]>([
    ['opencode', 'by the rule for files', 'const kept = 1', true],
    ['opencode', 'as earlier output', 'return await tools.opencode.session.read({})', false],
    ['opencode', 'as saved output', 'const kept = await file("/invented/data/opencode/opencode.db")', false],
    ['goose', 'by the rule for files', 'const kept = 1', true],
    ['goose', 'as earlier output', 'return await Chatrecall.chatrecall({})', false],
  ])('of %s after one that is dropped %s is dropped, also in the next capture', (agent, _why, code, hit) => {
    const tool = tools[agent];
    const running = createRunningSessions(agent, {});

    const found = [running.drops(tool, later, false), running.drops(tool, { code }, hit), running.drops(tool, later, false)];
    const next = createRunningSessions(agent, running.snapshot());

    expect([...found, next.drops(tool, later, false), next.drops('shell', { command: 'ls' }, false)])
      .toEqual([false, true, true, true, false]);
  });

  it('is judged by itself after a dropped call of another tool', () => {
    const running = createRunningSessions('goose', {});

    running.drops('shell', { command: 'cat .env' }, true);

    expect([running.drops('execute', later, false), running.snapshot()]).toEqual([false, {}]);
  });

  it('is judged by itself for Codex', () => {
    const running = createRunningSessions('codex', {});

    running.drops('exec', 'text(load("a"))', true);

    expect([running.drops('exec', 'text(1)', false), running.snapshot()]).toEqual([false, {}]);
  });
});

describe('a capture of a session with background commands', () => {
  let p: ProjectRef;
  let folder: string;
  beforeEach(() => {
    p = unwrap(checkActiveProject(initializedRoot()));
    unwrap(repairAtStart(p));
    folder = sourceFolder();
  });
  afterEach(() => {
    rmSync(p.root, { recursive: true });
    rmSync(folder, { recursive: true });
  });

  const call = (n: number, id: string, name: string, input: object) => assistantEntry(n, [toolUse(id, name, input)], {}, p.root);
  const notice = (n: number, id: string, body: string) => userEntry(
    n, `<task-notification>\n<task-id>${id}</task-id>\n${body}\n</task-notification>`, { origin: { kind: 'task-notification' } }, p.root,
  );
  const capture = (path: string) => captureSession(p, SESSION, { sources: [{ key: 'main', path }] });
  const texts = () => storedEvents(p, SESSION).filter(event => event.kind !== 'tool_use').map(event => event.text);

  it('drops the later output of a command that reads a listed file, and keeps the output of another one', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      call(1, 'tu_a', 'Bash', { command: 'cat .env', run_in_background: true }), resultEntry(2, 'tu_a', started(HIT), p.root),
      call(3, 'tu_b', 'Bash', { command: 'npm test', run_in_background: true }), resultEntry(4, 'tu_b', started(CLEAN), p.root),
      call(5, 'tu_c', 'BashOutput', { bash_id: HIT }), resultEntry(6, 'tu_c', CONTENT, p.root),
      call(7, 'tu_d', 'BashOutput', { bash_id: CLEAN }), resultEntry(8, 'tu_d', 'all tests pass', p.root),
    ]));
    await capture(path);
    expect(texts()).toEqual([LISTED_FILE_DROP, started(CLEAN), LISTED_FILE_DROP, 'all tests pass']);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('drops the later output in a later capture', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      call(1, 'tu_a', 'Bash', { command: 'cat .env' }), resultEntry(2, 'tu_a', started(HIT), p.root),
      call(3, 'tu_b', 'Bash', { command: 'npm test' }), resultEntry(4, 'tu_b', started(CLEAN), p.root),
    ]));
    await capture(path);
    expect(storedFile(p, SESSION)?.open_tool_pairs).toEqual({ [`task:${HIT}`]: true, [`task:${CLEAN}`]: false });
    appendSourceFile(path, jsonl([
      call(5, 'tu_c', 'TaskOutput', { task_id: HIT }), resultEntry(6, 'tu_c', CONTENT, p.root),
      call(7, 'tu_d', 'Read', { file_path: `/tmp/claude-1/x/tasks/${CLEAN}.output` }), resultEntry(8, 'tu_d', 'all tests pass', p.root),
    ]));
    await capture(path);
    expect(texts().slice(2)).toEqual([LISTED_FILE_DROP, 'all tests pass']);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('rebuilds the tasks when the source file starts over', async () => {
    const calls = [
      call(1, 'tu_a', 'Bash', { command: 'cat .env' }), resultEntry(2, 'tu_a', started(HIT), p.root),
      call(3, 'tu_b', 'Bash', { command: 'npm test' }), resultEntry(4, 'tu_b', started(CLEAN), p.root),
    ];
    const path = writeSourceFile(folder, 'a.jsonl', jsonl(calls));
    await capture(path);
    writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(9, 'new head', {}, p.root), ...calls,
      call(5, 'tu_c', 'BashOutput', { bash_id: HIT }), resultEntry(6, 'tu_c', CONTENT, p.root),
      call(7, 'tu_d', 'BashOutput', { bash_id: CLEAN }), resultEntry(8, 'tu_d', 'all tests pass', p.root),
    ]));
    await capture(path);
    expect(texts()).toEqual([LISTED_FILE_DROP, started(CLEAN), 'new head', LISTED_FILE_DROP, 'all tests pass']);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('drops a notice of a hit that waited in the queue', async () => {
    const prompt = `<task-notification><task-id>${HIT}</task-id><event>${CONTENT}</event></task-notification>`;
    const queued = { ...userEntry(3, '', {}, p.root), type: 'attachment', attachment: { type: 'queued_command', prompt } };
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      call(1, 'tu_a', 'Monitor', { command: 'tail -f .env' }), resultEntry(2, 'tu_a', `Monitor started (task ${HIT}, x)`, p.root), queued,
    ]));
    await capture(path);
    expect(texts()).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP]);
  });

  it('follows a command that reads the output of a hit in the background', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      call(1, 'tu_a', 'Bash', { command: 'cat .env' }), resultEntry(2, 'tu_a', started(HIT), p.root),
      call(3, 'tu_b', 'Bash', { command: `tail -f ${HIT}.output` }), resultEntry(4, 'tu_b', started('b6second1'), p.root),
      call(5, 'tu_c', 'BashOutput', { bash_id: 'b6second1' }), resultEntry(6, 'tu_c', CONTENT, p.root),
    ]));
    await capture(path);
    expect(texts()).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP, LISTED_FILE_DROP]);
  });

  it('uses the task id of the entry when the text starts with output', async () => {
    const moved = { ...resultEntry(2, 'tu_a', 'first lines', p.root), toolUseResult: { backgroundTaskId: CLEAN } };
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      call(1, 'tu_a', 'Bash', { command: 'npm test' }), moved,
      call(3, 'tu_b', 'BashOutput', { bash_id: CLEAN }), resultEntry(4, 'tu_b', 'all tests pass', p.root),
    ]));
    await capture(path);
    expect(texts()).toEqual(['first lines', 'all tests pass']);
  });

  const results = () => storedEvents(p, SESSION).filter(event => event.kind === 'tool_result').map(event => event.text);
  const calls = () => storedEvents(p, SESSION).filter(event => event.kind === 'tool_use').map(event => event.text);

  it.each([
    '.aider.chat.history.md', '.crush/crush.db', '~/.cline/data/sessions/a/a.messages.json',
    '{README.md,.aider.chat.history.md}', '{a,.crush}', '{.crush,a}', '.aider{.chat.history.md,x}',
    '{docs,.cline}/data/sessions/a/messages.json', '.cline/data/{notes,sessions}/a/messages.json',
  ])('keeps a Claude Code call that prints %s whole, and drops its result', async file => {
    const input = { command: `cat ${file}` };
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([call(1, 'tu_a', 'Bash', input), resultEntry(2, 'tu_a', CONTENT, p.root)]));

    await capture(path);

    expect([calls(), results()]).toEqual([[JSON.stringify(input)], [LISTED_FILE_DROP]]);
  });

  it.each([
    'ls {README.md,docs}', 'ls src/{a,b}.ts', 'cat {crush,aider}-notes.md',
    `printf '%s' '{"paths":["crush","aider","cline"]}'`,
  ])('keeps the result of %s', async command => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      call(1, 'tu_a', 'Bash', { command }), resultEntry(2, 'tu_a', CONTENT, p.root),
    ]));

    await capture(path);

    expect(results()).toEqual([CONTENT]);
  });

  it('drops the result of a read and of a search that name a session file, and of a call in such a folder', async () => {
    const inside = assistantEntry(5, [toolUse('tu_c', 'Bash', { command: 'cat logs/a' })], {}, `${p.root}/.crush`);
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      call(1, 'tu_a', 'Read', { file_path: '.aider.input.history' }), resultEntry(2, 'tu_a', CONTENT, p.root),
      call(3, 'tu_b', 'Grep', { pattern: 'a', path: '.crush' }), resultEntry(4, 'tu_b', CONTENT, p.root),
      inside, resultEntry(6, 'tu_c', CONTENT, p.root),
      call(7, 'tu_d', 'Read', { file_path: '.crush.json' }), resultEntry(8, 'tu_d', 'a clean result', p.root),
    ]));

    await capture(path);

    expect(results()).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP, LISTED_FILE_DROP, 'a clean result']);
  });

  it('drops the later output of a command that prints a session file in the background', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      call(1, 'tu_a', 'Bash', { command: 'cat .crush/crush.db', run_in_background: true }),
      resultEntry(2, 'tu_a', started(HIT), p.root),
    ]));
    await capture(path);
    appendSourceFile(path, jsonl([call(3, 'tu_b', 'BashOutput', { bash_id: HIT }), resultEntry(4, 'tu_b', CONTENT, p.root)]));

    await capture(path);

    expect(results()).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP]);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('drops a notice with lines of a monitor that reads a listed file, and keeps the other notices', async () => {
    const monitor = (id: string) => `Monitor started (task ${id}, expires in 15m).`;
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      call(1, 'tu_a', 'Monitor', { command: 'tail -f .env' }), resultEntry(2, 'tu_a', monitor(HIT), p.root),
      call(3, 'tu_b', 'Monitor', { command: 'tail -f build.log' }), resultEntry(4, 'tu_b', monitor(CLEAN), p.root),
      notice(5, HIT, `<event>${CONTENT}</event>`), notice(6, CLEAN, '<event>build done</event>'),
      notice(7, 'b7unknown', `<event>${CONTENT}</event>`), notice(8, 'b7unknown', '<status>completed</status>'),
      userEntry(9, 'What is <task-notification><task-id>b7unknown</task-id><event>?', {}, p.root),
    ]));
    await capture(path);
    const [, , ...rest] = texts();
    expect(rest).toEqual([
      LISTED_FILE_DROP, expect.stringContaining('build done'), LISTED_FILE_DROP, expect.stringContaining('completed'),
      expect.stringContaining('What is'),
    ]);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });
});
