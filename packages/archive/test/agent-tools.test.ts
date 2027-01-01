import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SOURCE_KEYS, parseAddedAgent, parseAgentKey } from '@internal/contract';
import type { AddedAgent, AgentKey, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureSession, storedEvents } from '../../../tests/helpers/session-capture.js';
import {
  assistantEntry, jsonl, resultEntry, sourceFolder, toolUse, userEntry, writeSourceFile,
} from '../../../tests/helpers/transcript.js';
import { withoutListedFiles } from '../src/agents/rows.js';
import { toolTableOf, toolUseOf } from '../src/agents/tools.js';
import { checkActiveProject } from '../src/project.js';
import {
  LISTED_FILE_DROP, MAX_OPEN_SECRET_PAIRS, MAX_PATH_VALUES, MAX_UNKNOWN_DEPTH, MAX_UNKNOWN_TEXTS, NO_CALL_DROP,
  agentResultDrop, judgeAgentUse, judgeStoredAgentUse, openAgentCall, restoreOpenPairs, snapshotOpenPairs,
} from '../src/redact/secret-files.js';
import type { OpenPairs } from '../src/redact/secret-files.js';
import { repairAtStart } from '../src/store/repair.js';

const agent = (name: string): AgentKey => unwrap(parseAgentKey(name));
const CODEX = agent('codex');
const OPENCODE = agent('opencode');
const PI = agent('pi');
const CLINE = agent('cline');
const CRUSH = agent('crush');
const KIMI = agent('kimi-code');
const QWEN = agent('qwen-code');
const GEMINI = agent('gemini-cli');
const CLAUDE = agent('claude-code');

// An invented value. No rule of the redaction knows it, so only the tool rule can keep it out.
const VALUE = ['opaque-', 'marker-', '4417'].join('');

const patch = (...lines: readonly string[]): string => ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n');

/** What the rule keeps of one call and of each copy of its result. */
function ruled(
  from: AgentKey | AddedAgent, tool: string, args: unknown, results: readonly string[] = [VALUE],
  open: OpenPairs = new Map(), callId = 'call_1',
) {
  const use = toolUseOf(from, tool, args);
  const call = judgeAgentUse(use, args);
  openAgentCall(open, callId, call.hit);
  return { use, hit: call.hit, input: call.input, results: results.map(result => agentResultDrop(open, callId) ?? result) };
}

/** The pairs as the next batch gets them. */
const nextBatch = (open: OpenPairs): OpenPairs => restoreOpenPairs(unwrap(snapshotOpenPairs(open)));

/** A tool that takes prose: only a path field of its arguments can name a file. */
const otherSamples = (...names: readonly string[]): Record<string, readonly unknown[]> =>
  Object.fromEntries(names.map(name => [name, [{ prompt: 'Invented task.', path: '.env' }]]));

/** For each agent, a read of the env file with each of its tools. */
const ENV_READS: ReadonlyArray<readonly [AgentKey, Readonly<Record<string, readonly unknown[]>>]> = [
  [CODEX, {
    exec_command: [
      '{"cmd": "cat .env"}', '{"cmd": ["bash", "-lc", "cat .env"], "workdir": "/work"}', { cmd: 'head -n 1 .env' },
    ],
    apply_patch: [
      patch('*** Add File: .env', `+KEY=${VALUE}`), patch('*** Update File: app/.env', '@@', `-KEY=${VALUE}`, '+KEY=x'),
      patch('*** Delete File: .env'), patch('*** Update File: notes.txt', '*** Move to: .env', '@@', ` KEY=${VALUE}`),
    ],
  }],
  [OPENCODE, {
    bash: [{ command: 'cat .env', description: 'Show the file' }],
    shell: [{ command: 'cat .env' }],
    read: [{ filePath: '/work/.env' }, { path: '/work/.env' }],
    write: [{ filePath: '/work/.env', content: `KEY=${VALUE}` }, { path: '.env', content: `KEY=${VALUE}` }],
    edit: [{ filePath: '/work/.env', oldString: 'KEY=', newString: `KEY=${VALUE}` }, { path: '.env', newString: VALUE }],
    apply_patch: [{ patchText: patch('*** Update File: app/.env', '@@', `-KEY=${VALUE}`, '+KEY=x') }],
    patch: [{ patchText: patch('*** Update File: app/.env', '@@', `-KEY=${VALUE}`, '+KEY=x') }],
    grep: [{ pattern: 'KEY', include: '.env*' }, { pattern: 'KEY', path: '.env', include: '*.ts' }],
    glob: [{ pattern: '*', path: '.env' }],
    ...otherSamples(
      'invalid', 'plan_exit', 'question', 'skill', 'subagent', 'task', 'todowrite', 'webfetch', 'websearch',
    ),
  }],
  [PI, {
    bash: [{ command: 'cat .env' }],
    read: [{ path: '/work/.env' }, { path: '@.env' }],
    write: [{ path: '.env', content: `KEY=${VALUE}` }],
    edit: [{ path: '.env', edits: [{ oldText: 'KEY=', newText: `KEY=${VALUE}` }] }],
    grep: [{ pattern: 'KEY', path: '.env' }, { pattern: 'KEY', path: '.', glob: '.env*' }],
    find: [{ pattern: '*', path: '.env' }],
    ls: [{ path: '.env' }],
  }],
  [KIMI, {
    Bash: [{ command: 'cat .env' }],
    Read: [{ path: '/work/.env' }],
    Write: [{ path: '.env', content: `KEY=${VALUE}` }],
    Edit: [{ path: '.env', old_string: 'KEY=', new_string: `KEY=${VALUE}` }],
    Grep: [{ pattern: 'KEY', path: '.env' }, { pattern: 'KEY', path: '.', glob: '.env*' }],
    Glob: [{ pattern: '*', path: '.env' }],
    Agent: [{ prompt: 'Invented task.', path: '.env' }],
  }],
  [QWEN, {
    run_shell_command: [{ command: 'cat .env', is_background: false }],
    monitor: [{ command: 'tail -f .env' }],
    read_file: [{ file_path: '/work/.env' }],
    zoom_image: [{ file_path: '.env' }],
    write_file: [{ file_path: '.env', content: `KEY=${VALUE}` }],
    edit: [{ file_path: '.env', old_string: 'KEY=', new_string: `KEY=${VALUE}` }],
    notebook_edit: [{ notebook_path: '.env', new_source: `KEY=${VALUE}` }],
    grep_search: [{ pattern: 'KEY', path: '.env' }, { pattern: 'KEY', path: '.', glob: '.env*' }],
    glob: [{ pattern: '*', path: '.env' }],
    list_directory: [{ path: '.env' }],
    ...otherSamples(
      'advisor', 'agent', 'ask_user_question', 'ask_user_question_async', 'autofix_pr', 'create_sub_session',
      'cron_create', 'cron_delete', 'cron_list', 'enter_plan_mode', 'enter_worktree', 'exit_plan_mode', 'exit_worktree',
      'get_context_remaining', 'get_goal', 'list_agents', 'list_sub_sessions', 'loop_wakeup', 'manage_memory',
      'mcp_events', 'propose_goal', 'prune_tool_result', 'report_findings', 'request_shutdown', 'save_memory',
      'search_memory', 'send_message', 'skill', 'structured_output', 'subscribe_mcp_event', 'task_create', 'task_list',
      'task_stop', 'task_update', 'team_create', 'team_delete', 'team_plan_approval', 'todo_write', 'tool_search',
      'update_goal', 'wait_for_user_input', 'wait_sub_sessions', 'web_fetch', 'web_search',
    ),
  }],
  [GEMINI, {
    run_shell_command: [{ command: 'cat .env' }],
    read_file: [{ file_path: '/work/.env' }],
    write_file: [{ file_path: '.env', content: `KEY=${VALUE}` }],
    replace: [{ file_path: '.env', old_string: 'KEY=', new_string: `KEY=${VALUE}` }],
    read_many_files: [{ include: ['src/a.ts', '.env'] }],
    grep_search: [{ pattern: 'KEY', dir_path: '.env' }, { pattern: 'KEY', dir_path: '.', include_pattern: '.env*' }],
    glob: [{ pattern: '*', dir_path: '.env' }],
    list_directory: [{ dir_path: '.env' }],
    get_internal_docs: [{ path: '.env' }],
    ...otherSamples(
      'activate_skill', 'ask_user', 'complete_task', 'enter_plan_mode', 'exit_plan_mode', 'google_web_search',
      'invoke_agent', 'list_background_processes', 'list_mcp_resources', 'tracker_add_dependency', 'tracker_create_task',
      'tracker_get_task', 'tracker_list_tasks', 'tracker_update_task', 'tracker_visualize', 'update_topic', 'web_fetch',
      'write_todos',
    ),
  }],
  [CRUSH, {
    bash: [{ command: 'cat .env' }, { command: 'cat config.json', working_dir: '.docker' }],
    shell_command: [{ command: 'cat .env' }],
    view: [{ file_path: '/work/.env' }],
    write: [{ file_path: '/work/.env', content: `KEY=${VALUE}` }],
    edit: [{ file_path: '.env', old_string: 'KEY=', new_string: `KEY=${VALUE}` }],
    multiedit: [{ file_path: '.env', edits: [{ old_string: 'KEY=', new_string: `KEY=${VALUE}` }] }],
    download: [{ url: 'https://example.invalid/env', file_path: '.env' }],
    grep: [{ pattern: 'KEY', path: '.env' }, { pattern: 'KEY', include: '.env*' }],
    glob: [{ pattern: '*', path: '.env' }],
    ls: [{ path: '.env' }],
    fetch: [{ url: 'https://example.invalid/env', file_path: '.env' }],
    ...otherSamples(
      'agent', 'agent_dispatch', 'agent_send', 'agent_status', 'agent_stop', 'agentic_fetch', 'crush_info', 'job_kill',
      'job_list', 'job_output', 'list_mcp_resources', 'question', 'recall', 'sourcegraph', 'todos', 'web_fetch',
      'web_search', 'mcp__archive__search', 'mcp__archive__show', 'mcp_archive_search', 'mcp_archive_show',
    ),
  }],
  [CLINE, {
    read_files: [
      { files: [{ path: '/work/a.ts' }, { path: '/work/.env' }] }, { paths: ['a.ts', '.env'] }, { file_path: '.env' },
      { files: '.env' }, { files: { path: '.env' } }, '/work/.env', '"/work/.env"',
    ],
    run_commands: [
      { commands: ['ls', 'cat .env'] }, { commands: 'cat .env' }, { command: 'cat .env' }, { cmd: 'cat .env' },
      'cat .env', { command: 'cat', args: ['.env'] }, { commands: [{ command: 'cat', args: ['.env'] }] },
    ],
    file: [{ type: 'file', path: '/work/.env', content: `KEY=${VALUE}` }],
    editor: [{ path: '/work/.env', old_text: 'KEY=', new_text: `KEY=${VALUE}` }],
    apply_patch: [
      { input: patch('*** Update File: .env', '@@', `+KEY=${VALUE}`) }, patch('*** Add File: .env', `+KEY=${VALUE}`),
    ],
    search_codebase: [{ queries: ['KEY'], path: '.env' }],
    ...otherSamples('ask_question', 'fetch_web_content', 'skills', 'submit_and_exit', 'switch_to_act_mode'),
  }],
];

describe('the tool tables', () => {
  it('gives each agent a table with a version of 1 to 40 characters with no control character', () => {
    for (const key of SOURCE_KEYS) expect(toolTableOf(agent(key)).version).toMatch(/^[\x20-\x7e]{1,40}$/u);
  });

  it('holds rows only for tools that are observed or named', () => {
    const rows = SOURCE_KEYS.filter(key => key !== 'claude-code')
      .map(key => [key, [...toolTableOf(agent(key)).tools.keys()]] as const)
      .filter(([, tools]) => tools.length > 0);
    expect(Object.fromEntries(rows)).toEqual({
      codex: ['exec_command', 'apply_patch'],
      opencode: [
        'bash', 'shell', 'read', 'write', 'edit', 'apply_patch', 'patch', 'grep', 'glob', 'invalid', 'plan_exit',
        'question', 'skill', 'subagent', 'task', 'todowrite', 'webfetch', 'websearch',
      ],
      pi: ['bash', 'read', 'write', 'edit', 'grep', 'find', 'ls'],
      'kimi-code': ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob', 'Agent'],
      cline: [
        'read_files', 'run_commands', 'file', 'editor', 'apply_patch', 'search_codebase', 'ask_question',
        'fetch_web_content', 'skills', 'submit_and_exit', 'switch_to_act_mode',
      ],
      crush: [
        'bash', 'shell_command', 'view', 'write', 'edit', 'multiedit', 'download', 'grep', 'glob', 'ls', 'fetch',
        'agent', 'agent_dispatch', 'agent_send', 'agent_status', 'agent_stop', 'agentic_fetch', 'crush_info',
        'job_kill', 'job_list', 'job_output', 'list_mcp_resources', 'question', 'recall', 'sourcegraph', 'todos',
        'web_fetch', 'web_search', 'mcp__archive__search', 'mcp__archive__show', 'mcp_archive_search',
        'mcp_archive_show',
      ],
      goose: [
        'shell', 'write', 'edit', 'tree', 'read_image', 'developer__shell', 'developer__write', 'developer__edit',
        'developer__tree', 'developer__read_image',
      ],
      'qwen-code': [
        'run_shell_command', 'monitor', 'read_file', 'zoom_image', 'write_file', 'edit', 'notebook_edit', 'grep_search',
        'glob', 'list_directory', 'advisor', 'agent', 'ask_user_question', 'ask_user_question_async', 'autofix_pr',
        'create_sub_session', 'cron_create', 'cron_delete', 'cron_list', 'enter_plan_mode', 'enter_worktree',
        'exit_plan_mode', 'exit_worktree', 'get_context_remaining', 'get_goal', 'list_agents', 'list_sub_sessions',
        'loop_wakeup', 'manage_memory', 'mcp_events', 'propose_goal', 'prune_tool_result', 'report_findings',
        'request_shutdown', 'save_memory', 'search_memory', 'send_message', 'skill', 'structured_output',
        'subscribe_mcp_event', 'task_create', 'task_list', 'task_stop', 'task_update', 'team_create', 'team_delete',
        'team_plan_approval', 'todo_write', 'tool_search', 'update_goal', 'wait_for_user_input', 'wait_sub_sessions',
        'web_fetch', 'web_search',
      ],
      'gemini-cli': [
        'run_shell_command', 'read_file', 'write_file', 'replace', 'read_many_files', 'grep_search', 'glob',
        'list_directory', 'get_internal_docs', 'activate_skill', 'ask_user', 'complete_task', 'enter_plan_mode',
        'exit_plan_mode', 'google_web_search', 'invoke_agent', 'list_background_processes', 'list_mcp_resources',
        'tracker_add_dependency', 'tracker_create_task', 'tracker_get_task', 'tracker_list_tasks', 'tracker_update_task',
        'tracker_visualize', 'update_topic', 'web_fetch', 'write_todos',
      ],
    });
  });

  // The side file of a session keeps the version of the table that judged its rows. If this test fails because you
  // changed the entries of an agent, raise the version of that agent in `tools.ts`. Then put the new version and the new
  // entries here.
  it('binds the entries of each table to its version', () => {
    const named = (entry: object, ...names: string[]) => Object.fromEntries(names.map(name => [name, entry]));
    const noTable = { version: '1', tools: {} };
    const expected = {
      'claude-code': {
        version: '1',
        tools: {
          ...named({ class: 'read' }, 'Read', 'NotebookRead', 'Grep'),
          ...named({ class: 'write' }, 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'),
          ...named({ class: 'shell' }, 'Bash'),
          ...named(
            { class: 'other' },
            'Agent', 'AskUserQuestion', 'BashOutput', 'CronCreate', 'CronDelete', 'CronList', 'EnterPlanMode',
            'EnterWorktree', 'ExitPlanMode', 'ExitWorktree', 'Glob', 'KillBash', 'KillShell', 'LS', 'ListAgents',
            'PushNotification', 'RemoteTrigger', 'ReportFindings', 'ScheduleWakeup', 'SendMessage', 'Skill',
            'SlashCommand', 'StructuredOutput', 'SubagentHandback', 'Task', 'TaskCreate', 'TaskGet', 'TaskList',
            'TaskOutput', 'TaskStop', 'TaskUpdate', 'TodoRead', 'TodoWrite', 'ToolSearch', 'WebFetch', 'WebSearch',
            'Workflow',
          ),
        },
      },
      codex: {
        version: '1',
        tools: { exec_command: { class: 'shell', commands: 'cmd' }, apply_patch: { class: 'write', patch: true } },
      },
      opencode: {
        version: '3',
        tools: {
          ...named({ class: 'shell', commands: 'command' }, 'bash', 'shell'),
          read: { class: 'read', paths: { field: ['filePath', 'path'] } },
          ...named({ class: 'write', paths: { field: ['filePath', 'path'] } }, 'write', 'edit'),
          ...named({ class: 'write', patch: 'patchText' }, 'apply_patch', 'patch'),
          grep: { class: 'read', paths: { field: 'include' } },
          glob: { class: 'other', paths: { field: 'path' } },
          ...named(
            { class: 'other' },
            'invalid', 'plan_exit', 'question', 'skill', 'subagent', 'task', 'todowrite', 'webfetch', 'websearch',
          ),
        },
      },
      pi: {
        version: '2',
        tools: {
          bash: { class: 'shell', commands: 'command' },
          ...named({ class: 'read', paths: { field: 'path' } }, 'read'),
          ...named({ class: 'write', paths: { field: 'path' } }, 'write', 'edit'),
          ...named({ class: 'read', paths: { field: 'path' } }, 'grep'),
          ...named({ class: 'other', paths: { field: 'path' } }, 'find', 'ls'),
        },
      },
      cline: {
        version: '2',
        tools: {
          read_files: { class: 'read', paths: { field: ['files', 'paths', 'file_path'], of: 'path' }, plain: true },
          run_commands: { class: 'shell', commands: ['commands', 'command', 'cmd'], words: 'args', plain: true },
          file: { class: 'read', paths: { field: 'path' } },
          editor: { class: 'write', paths: { field: 'path' } },
          apply_patch: { class: 'write', patch: 'input', plain: true },
          search_codebase: { class: 'read', paths: { field: 'path' } },
          ...named(
            { class: 'other' }, 'ask_question', 'fetch_web_content', 'skills', 'submit_and_exit', 'switch_to_act_mode',
          ),
        },
      },
      'kimi-code': {
        version: '2',
        tools: {
          Bash: { class: 'shell', commands: 'command' },
          Read: { class: 'read', paths: { field: 'path' } },
          ...named({ class: 'write', paths: { field: 'path' } }, 'Write', 'Edit'),
          Grep: { class: 'read', paths: { field: 'path' } },
          Glob: { class: 'other', paths: { field: 'path' } },
          Agent: { class: 'other' },
        },
      },
      'qwen-code': {
        version: '2',
        tools: {
          ...named({ class: 'shell', commands: 'command' }, 'run_shell_command', 'monitor'),
          ...named({ class: 'read', paths: { field: 'file_path' } }, 'read_file', 'zoom_image'),
          ...named({ class: 'write', paths: { field: 'file_path' } }, 'write_file', 'edit'),
          notebook_edit: { class: 'write', paths: { field: 'notebook_path' } },
          grep_search: { class: 'read', paths: { field: 'path' } },
          ...named({ class: 'other', paths: { field: 'path' } }, 'glob', 'list_directory'),
          ...named(
            { class: 'other' },
            'advisor', 'agent', 'ask_user_question', 'ask_user_question_async', 'autofix_pr', 'create_sub_session',
            'cron_create', 'cron_delete', 'cron_list', 'enter_plan_mode', 'enter_worktree', 'exit_plan_mode',
            'exit_worktree', 'get_context_remaining', 'get_goal', 'list_agents', 'list_sub_sessions', 'loop_wakeup',
            'manage_memory', 'mcp_events', 'propose_goal', 'prune_tool_result', 'report_findings', 'request_shutdown',
            'save_memory', 'search_memory', 'send_message', 'skill', 'structured_output', 'subscribe_mcp_event',
            'task_create', 'task_list', 'task_stop', 'task_update', 'team_create', 'team_delete', 'team_plan_approval',
            'todo_write', 'tool_search', 'update_goal', 'wait_for_user_input', 'wait_sub_sessions', 'web_fetch',
            'web_search',
          ),
        },
      },
      'gemini-cli': {
        version: '2',
        tools: {
          run_shell_command: { class: 'shell', commands: 'command' },
          read_file: { class: 'read', paths: { field: 'file_path' } },
          ...named({ class: 'write', paths: { field: 'file_path' } }, 'write_file', 'replace'),
          read_many_files: { class: 'read', paths: { field: 'include' } },
          grep_search: { class: 'read', paths: { field: 'dir_path' } },
          ...named({ class: 'other', paths: { field: 'dir_path' } }, 'glob', 'list_directory'),
          get_internal_docs: { class: 'other', paths: { field: 'path' } },
          ...named(
            { class: 'other' },
            'activate_skill', 'ask_user', 'complete_task', 'enter_plan_mode', 'exit_plan_mode', 'google_web_search',
            'invoke_agent', 'list_background_processes', 'list_mcp_resources', 'tracker_add_dependency',
            'tracker_create_task', 'tracker_get_task', 'tracker_list_tasks', 'tracker_update_task', 'tracker_visualize',
            'update_topic', 'web_fetch', 'write_todos',
          ),
        },
      },
      goose: {
        version: '1',
        tools: Object.fromEntries(['', 'developer__'].flatMap(prefix => [
          [`${prefix}shell`, { class: 'shell', commands: 'command' }],
          [`${prefix}write`, { class: 'write', paths: { field: 'path' } }],
          [`${prefix}edit`, { class: 'write', paths: { field: 'path' } }],
          [`${prefix}tree`, { class: 'other', paths: { field: 'path' } }],
          [`${prefix}read_image`, { class: 'read', paths: { field: 'source' } }],
        ])),
      },
      crush: {
        version: '1',
        tools: {
          bash: { class: 'shell', commands: 'command' },
          shell_command: { class: 'shell', commands: 'command' },
          view: { class: 'read', paths: { field: 'file_path' } },
          write: { class: 'write', paths: { field: 'file_path' } },
          edit: { class: 'write', paths: { field: 'file_path' } },
          multiedit: { class: 'write', paths: { field: 'file_path' } },
          download: { class: 'write', paths: { field: 'file_path' } },
          grep: { class: 'read', paths: { field: ['path', 'include'] } },
          glob: { class: 'other', paths: { field: 'path' } },
          ls: { class: 'other', paths: { field: 'path' } },
          fetch: { class: 'other', paths: { field: ['file_path'] } },
          ...Object.fromEntries([
            'agent', 'agent_dispatch', 'agent_send', 'agent_status', 'agent_stop', 'agentic_fetch', 'crush_info',
            'job_kill', 'job_list', 'job_output', 'list_mcp_resources', 'question', 'recall', 'sourcegraph', 'todos',
            'web_fetch', 'web_search', 'mcp__archive__search', 'mcp__archive__show', 'mcp_archive_search',
            'mcp_archive_show',
          ].map(name => [name, { class: 'other' }])),
        },
      },
      aider: noTable, 'copilot-cli': noTable,
    };

    const tables = SOURCE_KEYS.map(key => {
      const { version, tools } = toolTableOf(agent(key));
      return [key, { version, tools: Object.fromEntries(tools) }] as const;
    });

    expect(Object.fromEntries(tables)).toEqual(expected);
  });

  it.each(ENV_READS)('leaves no value of the env file for each tool of %s', (from, samples) => {
    expect(Object.keys(samples)).toEqual([...toolTableOf(from).tools.keys()]);
    for (const [tool, forms] of Object.entries(samples)) {
      for (const args of forms) {
        const kept = ruled(from, tool, args);
        expect(kept, `${tool} ${JSON.stringify(args)}`).toMatchObject({ hit: true, results: [LISTED_FILE_DROP] });
        expect(kept.use.class, tool).not.toBe('unknown');
        expect(JSON.stringify([kept.input, kept.results]), tool).not.toContain(VALUE);
      }
    }
  });

  it.each<readonly [AgentKey, string, unknown, ReturnType<typeof toolUseOf>]>([
    [CODEX, 'exec_command', '{"cmd": "npm test"}', { class: 'shell', paths: [], commands: ['npm test'] }],
    [CODEX, 'exec_command', '{"cmd": ["ls", "-l"]}', { class: 'shell', paths: [], commands: ['ls', '-l'] }],
    [CODEX, 'apply_patch', patch('*** Add File: a.ts', '+x', '*** Delete File: b.ts'),
      { class: 'write', paths: ['a.ts', 'b.ts'], commands: [] }],
    [OPENCODE, 'read', { filePath: '/work/a.ts' }, { class: 'read', paths: ['/work/a.ts'], commands: [] }],
    [OPENCODE, 'read', { path: 'a.ts' }, { class: 'read', paths: ['a.ts'], commands: [] }],
    [OPENCODE, 'write', { path: 'a.ts', content: 'x' }, { class: 'write', paths: ['a.ts'], commands: [] }],
    [PI, 'bash', { command: 'ls' }, { class: 'shell', paths: [], commands: ['ls'] }],
    [CLINE, 'read_files', { files: [{ path: 'a.ts' }, { path: 'b.ts' }] }, { class: 'read', paths: ['a.ts', 'b.ts'], commands: [] }],
    [CLINE, 'run_commands', '{"commands": ["ls"]}', { class: 'shell', paths: [], commands: ['ls'] }],
  ])('maps a call of %s to %s with %j', (from, tool, args, use) => {
    expect(toolUseOf(from, tool, args)).toEqual(use);
    expect(judgeAgentUse(use, args)).toEqual({ hit: false, input: args });
  });

  it.each<readonly [AgentKey | AddedAgent, string, unknown]>([
    [CODEX, 'exec_command', 'cat notes.txt'], [CODEX, 'exec_command', '{"cmd": "ls"'],
    [CODEX, 'exec_command', '"ls"'], [CODEX, 'exec_command', '{"command": "ls"}'], [CODEX, 'exec_command', '{"cmd": 7}'],
    [CODEX, 'exec_command', '{"cmd": []}'], [CODEX, 'exec_command', '{"cmd": ["ls", 7]}'], [CODEX, 'exec_command', null],
    [CLINE, 'read_files', { files: [] }], [CLINE, 'read_files', { files: [{ name: 'a.ts' }] }],
    [CLINE, 'read_files', {}], [OPENCODE, 'read', {}], [CODEX, 'view_image', { path: 'a.png' }],
    [CLINE, 'read_files', { paths: 7 }], [CLINE, 'read_files', '{"files": [{"path": ".env"'], [CLINE, 'read_files', '["a.ts"]'],
    [CLINE, 'run_commands', {}], [CLINE, 'run_commands', { command: 'ls', args: '-l' }],
    [CLINE, 'run_commands', { commands: [{ command: 7 }] }], [CLINE, 'run_commands', '["ls"]'],
    [CLINE, 'search_codebase', { queries: ['KEY'] }], [CLINE, 'apply_patch', { input: 7 }],
    [CLINE, 'apply_patch', 'no patch'], [CLINE, 'team_run_task', { task: 'x' }],
    [OPENCODE, 'read', { path: 7 }], [OPENCODE, 'edit', { filePath: 'a.ts', path: { name: '.env' } }],
    [CODEX, 'constructor', {}], [agent('aider'), 'bash', '{"command": "ls"}'], [unwrap(parseAddedAgent('my-agent')), 'bash', {}],
  ])('gives the class unknown to a call that the table of %s can not read: %s %j', (from, tool, args) => {
    expect(toolUseOf(from, tool, args)).toEqual({ class: 'unknown', paths: [], commands: [] });
  });

  it('tests an argument that is no JSON as a text', () => {
    expect(ruled(CODEX, 'exec_command', 'cat .env')).toMatchObject({ hit: true, input: LISTED_FILE_DROP });
  });

  it.each<readonly [string, unknown, readonly string[], readonly string[]]>([
    ['read_files', { files: [{ path: 'a.ts' }], paths: ['b.ts'], file_path: 'c.ts' }, ['a.ts', 'b.ts', 'c.ts'], []],
    ['read_files', 'a.ts', ['a.ts'], []],
    ['run_commands', 'npm test', [], ['npm test']],
    ['run_commands', { command: 'ls', args: ['-l', 'src'] }, [], ['ls -l src']],
    ['run_commands', { commands: ['ls', { command: 'cat', args: ['a.ts'] }], cmd: 'pwd' }, [], ['ls', 'cat a.ts', 'pwd']],
  ])('reads the loose form of %s of Cline: %j', (tool, args, paths, commands) => {
    expect(toolUseOf(CLINE, tool, args)).toMatchObject({ paths, commands });
  });
});

describe('the file names of a patch', () => {
  it.each([
    patch('*** Add File: a.ts', '+x', '*** Update File: b.ts', '*** Move to: c.ts', '@@ fn', ' x', '-y', '+z', '*** End of File'),
    `<<'EOF'\n${patch('  *** Add File: a.ts  ', '+*** Add File: .env')}EOF\n`,
    patch('*** Environment ID: remote', '*** Add File: a.ts', '+x').replaceAll('\n', '\r\n'),
  ])('are read from %j', text => {
    const use = toolUseOf(CODEX, 'apply_patch', text);
    expect(use.class).toBe('write');
    expect(use.paths[0]).toBe('a.ts');
    expect(use.paths).not.toContain('.env');
  });

  it.each([
    '', 'change the notes', patch(), patch('@@', '+x'), patch('*** Add File: '), patch('*** Add File:a.ts'),
    patch('*** Add File: a.ts', '*** Copy File: b.ts'), '*** Add File: a.ts\n+x\n', '*** Begin Patch\n*** Add File: a.ts\n+x\n',
  ])('can not be read from %j, so the class is unknown', text => {
    expect(toolUseOf(CODEX, 'apply_patch', text).class).toBe('unknown');
  });

  it('are not decoded from JSON, and the other form is tested as text', () => {
    const args = JSON.stringify({ input: patch('*** Add File: .env', `+KEY=${VALUE}`) });
    expect(ruled(CODEX, 'apply_patch', args)).toMatchObject({ hit: true, input: LISTED_FILE_DROP, results: [LISTED_FILE_DROP] });
  });

  it('that are too many to judge are a hit', () => {
    const many = (count: number) => patch(...Array.from({ length: count }, (_, at) => `*** Delete File: a${at}.ts`));
    expect(ruled(CODEX, 'apply_patch', many(MAX_PATH_VALUES)).hit).toBe(false);
    expect(ruled(CODEX, 'apply_patch', many(MAX_PATH_VALUES + 1)).hit).toBe(true);
  });
});

describe('the judgement of a call of another agent', () => {
  it.each([
    { a: [{ b: { path: '/work/.env' } }] }, { steps: [['cat', '.env']] }, { commands: ['ls', 'cat .env'] },
    { path: '/work/src/../.env' }, { path: '..\\keys\\ID_RSA' }, { target: '/Work/.ENV' }, { line: 'CAT .Env' },
    { uri: 'file:///work/%2Eenv' }, { note: 'Read @.env now' }, { glob: '*.{pem,key}' }, { '/work/.env': 1 },
    { payload: '{"cmd":"cat \\u002eenv"}' }, 'cat .env', ['.env'],
  ])('drops input and result of an unknown tool with %j', args => {
    expect(ruled(CODEX, 'some_tool', args)).toMatchObject({ hit: true, input: LISTED_FILE_DROP, results: [LISTED_FILE_DROP] });
  });

  it.each([
    { query: 'x' }, { path: '/work/src/../a.ts' }, { steps: [['ls']], count: 3, all: true, after: null }, {}, null, 7, '',
  ])('keeps input and result of an unknown tool with %j', args => {
    expect(ruled(CODEX, 'some_tool', args)).toMatchObject({ hit: false, input: args, results: [VALUE] });
  });

  it('drops an unknown call with more texts than the limit', () => {
    const texts = (count: number) => ({ list: Array.from({ length: count }, () => 'a') });
    expect(ruled(CODEX, 'some_tool', texts(MAX_UNKNOWN_TEXTS)).hit).toBe(false);
    expect(ruled(CODEX, 'some_tool', texts(MAX_UNKNOWN_TEXTS + 1))).toMatchObject({ hit: true, input: LISTED_FILE_DROP });
    expect(MAX_UNKNOWN_TEXTS).toBe(256);
  });

  it('drops an unknown call that nests deeper than the limit, also inside a JSON text', () => {
    const nested = (depth: number, leaf: unknown) =>
      Array.from({ length: depth }).reduce<unknown>(value => ({ a: value }), leaf);
    expect(ruled(CODEX, 'some_tool', nested(MAX_UNKNOWN_DEPTH, 'x')).hit).toBe(false);
    expect(ruled(CODEX, 'some_tool', nested(MAX_UNKNOWN_DEPTH + 1, 'x')).hit).toBe(true);
    expect(ruled(CODEX, 'some_tool', nested(8, JSON.stringify(nested(9, 'x')))).hit).toBe(true);
    expect(MAX_UNKNOWN_DEPTH).toBe(16);
  });

  it('drops a shell call that nests deeper than the limit, and throws at no depth', () => {
    const nested = (depth: number) =>
      `{"cmd":"ls","x":${'['.repeat(depth)}${']'.repeat(depth)}}`;
    // The list of `x` is at depth 1, so the innermost of 16 lists is at depth 16.
    expect(ruled(CODEX, 'exec_command', nested(MAX_UNKNOWN_DEPTH)).hit).toBe(false);
    expect(ruled(CODEX, 'exec_command', nested(MAX_UNKNOWN_DEPTH + 1)).hit).toBe(true);
    const deep = ruled(CODEX, 'exec_command', nested(100_000));
    expect(deep.input).toEqual({ paths: [], commands: ['ls'] });
    expect(deep.results).toEqual([LISTED_FILE_DROP]);
  });

  it('keeps of a hit only the paths and the commands that the rule read', () => {
    const args = { files: [{ path: '/work/.env', content: VALUE }], note: VALUE };
    expect(ruled(CLINE, 'read_files', args).input).toEqual({ paths: ['/work/.env'], commands: [] });
    expect(ruled(CODEX, 'exec_command', '{"cmd": "cat .env"}').input).toEqual({ paths: [], commands: ['cat .env'] });
  });

  it('judges a path field that the table does not read', () => {
    expect(ruled(CLINE, 'read_files', { files: [{ path: 'a.ts' }], path: '.env' }).hit).toBe(true);
  });

  it.each(['read', 'write', 'shell'] as const)('counts a %s use with nothing to judge as a hit', toolClass => {
    expect(judgeAgentUse({ class: toolClass, paths: [], commands: [] }, {}).hit).toBe(true);
  });
});

describe('a call of an agent that names a session file of Cline, Crush or Aider', () => {
  const judged = (from: typeof CODEX, tool: string, input: unknown, cwd?: string) =>
    judgeAgentUse(toolUseOf(from, tool, input), input, cwd);

  it.each([
    [CODEX, 'exec_command', '{"cmd": "cat .aider.chat.history.md"}'],
    [CODEX, 'apply_patch', patch('*** Update File: .crush/a', '@@', '+x')],
    [OPENCODE, 'bash', { command: 'sqlite3 .crush/crush.db .dump' }],
    [CLINE, 'run_commands', { commands: ['ls', 'cat ~/.cline/data/db/a'] }],
    [PI, 'read', { path: '/work/app/.aider.input.history' }],
    [PI, 'some_tool', { note: ['see .aider.llm.history'] }],
  ])('drops only the result for %s and its tool %s, and keeps the call whole', (from, tool, input) => {
    expect(judged(from, tool, input)).toEqual({ hit: false, input, resultOnly: true });
  });

  it('judges the current folder, and no text that names no place', () => {
    expect(judged(OPENCODE, 'bash', { command: 'ls' }, '/work/app/.crush').resultOnly).toBe(true);
    expect(judged(OPENCODE, 'task', { prompt: 'Read .crush/crush.db' }).resultOnly).toBeUndefined();
    expect(judged(OPENCODE, 'write', { filePath: '.gitignore', content: '.crush/' }).resultOnly).toBeUndefined();
  });

  it('judges a stored call again', () => {
    const text = '{"cmd":"cat .aider.chat.history.md"}';

    expect(judgeStoredAgentUse(input => toolUseOf(CODEX, 'exec_command', input), text))
      .toEqual({ hit: false, input: JSON.parse(text), resultOnly: true });
  });
});

describe('the listed file of the Docker folder', () => {
  it.each([
    [CODEX, 'exec_command', '{"cmd": "cat config.json", "workdir": "/home/me/.docker"}'],
    [CODEX, 'exec_command', '{"cmd": "true\\ncat config.json", "workdir": "/home/me/.docker"}'],
    [OPENCODE, 'bash', { command: 'cd ~/.docker && cat config.json' }],
    [CLINE, 'run_commands', { commands: ['cd ~/.docker', 'cat config.json'] }],
    [PI, 'open_file', { dir: '/home/me/.docker', name: 'config.json' }],
  ])('hits for %s and its tool %s, also if the folder and the name stand apart', (from, tool, args) => {
    expect(ruled(from, tool, args)).toMatchObject({ hit: true, results: [LISTED_FILE_DROP] });
  });

  it('hits if the folder is the current one', () => {
    const args = { command: 'cat config.json' };
    const use = toolUseOf(OPENCODE, 'bash', args);
    expect(judgeAgentUse(use, args, '/home/me/.docker').hit).toBe(true);
    expect(judgeAgentUse(use, args, '/home/me/app').hit).toBe(false);
  });

  it('does not judge the lines of a patch', () => {
    const args = patch('*** Update File: notes.md', '@@', '+cd .docker; cat config.json');
    expect(ruled(CODEX, 'apply_patch', args).hit).toBe(false);
  });
});

describe('a file that the person attaches in Cline', () => {
  // The reader gives the block as a call of class `read` with the path only. The rule drops the content also with it.
  const attached = (path: string, content: string) => {
    const block = { type: 'file', path, content };
    return ruled(CLINE, 'file', { path: block.path }, [block.content]);
  };

  it('leaves no value of the env file in the output of the rule', () => {
    const kept = attached('/work/.env', `KEY=${VALUE}\n`);
    expect(kept.use).toEqual({ class: 'read', paths: ['/work/.env'], commands: [] });
    expect(kept.results).toEqual([LISTED_FILE_DROP]);
    expect(JSON.stringify(kept)).not.toContain(VALUE);
  });

  it('keeps a normal file', () => {
    expect(attached('/work/notes.md', 'Invented notes.')).toMatchObject({
      hit: false, input: { path: '/work/notes.md' }, results: ['Invented notes.'],
    });
  });
});

describe('the results of the calls of another agent', () => {
  const clean = (open: OpenPairs, callId: string) => openAgentCall(open, callId, false);

  it('keeps a result that comes in the batch after its clean call', () => {
    const open: OpenPairs = new Map();
    clean(open, 'call_a');
    expect(unwrap(snapshotOpenPairs(open))).toEqual({ call_a: false });
    const next = nextBatch(open);
    expect(agentResultDrop(next, 'call_a')).toBeUndefined();
    expect(unwrap(snapshotOpenPairs(next))).toEqual({});
  });

  it('drops a result that has no judged call', () => {
    expect(agentResultDrop(new Map(), 'call_a')).toBe(NO_CALL_DROP);
  });

  it('drops a second result of a clean call, because its call is closed', () => {
    const open: OpenPairs = new Map();
    clean(open, 'call_a');
    expect([agentResultDrop(open, 'call_a'), agentResultDrop(open, 'call_a')]).toEqual([undefined, NO_CALL_DROP]);
  });

  it('drops each copy of the output of a hit, also in a later batch', () => {
    const open: OpenPairs = new Map();
    openAgentCall(open, 'call_a', true);
    expect(agentResultDrop(open, 'call_a')).toBe(LISTED_FILE_DROP);
    expect(agentResultDrop(nextBatch(open), 'call_a')).toBe(LISTED_FILE_DROP);
  });

  it.each(['pi', 'kimi-code', 'qwen-code'])(
    'ends an answered hit for %s, which gives a call id again, and still drops a second result', agent => {
      const open: OpenPairs = new Map();
      openAgentCall(open, 'call_a', true);
      expect(agentResultDrop(open, 'call_a', agent)).toBe(LISTED_FILE_DROP);
      expect(agentResultDrop(nextBatch(open), 'call_a', agent)).toBe(NO_CALL_DROP);
      clean(open, 'call_a');
      expect(agentResultDrop(open, 'call_a', agent)).toBeUndefined();
    });

  it('keeps a hit if a second call with the same id is clean and no result came', () => {
    const open: OpenPairs = new Map();
    openAgentCall(open, 'call_a', true);
    clean(open, 'call_a');
    expect(agentResultDrop(open, 'call_a')).toBe(LISTED_FILE_DROP);
  });

  it('keeps no pair for a call with no id, so its result is dropped', () => {
    const open: OpenPairs = new Map();
    openAgentCall(open, '', false);
    expect(open.size).toBe(0);
    expect(agentResultDrop(open, '')).toBe(NO_CALL_DROP);
  });

  it('keeps at most the limit of open calls, and the oldest goes, also a hit', () => {
    const open: OpenPairs = new Map();
    openAgentCall(open, 'call_env', true);
    clean(open, 'call_old');
    for (let at = 2; at < MAX_OPEN_SECRET_PAIRS; at += 1) clean(open, `call_${at}`);
    expect(open.size).toBe(MAX_OPEN_SECRET_PAIRS);
    clean(open, 'call_new');
    expect(open.size).toBe(MAX_OPEN_SECRET_PAIRS);
    expect(agentResultDrop(open, 'call_env')).toBe(NO_CALL_DROP);
    expect(agentResultDrop(open, 'call_old')).toBeUndefined();
  });

  it('drops the oldest open call also after a batch, and keeps the order of the calls', () => {
    const open: OpenPairs = new Map();
    clean(open, 'call_old');
    openAgentCall(open, 'call_env', true);
    for (let at = 2; at < MAX_OPEN_SECRET_PAIRS; at += 1) clean(open, `call_${at}`);
    const next = nextBatch(open);
    clean(next, 'call_new');
    expect(agentResultDrop(next, 'call_old')).toBe(NO_CALL_DROP);
    expect(agentResultDrop(next, 'call_env')).toBe(LISTED_FILE_DROP);
    expect(agentResultDrop(next, 'call_2')).toBeUndefined();
  });
});

describe('a read of the env file with each tool of Claude Code', () => {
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

  const storeText = (): string => readdirSync(p.root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');

  it('leaves no value in any store file', async () => {
    const path = `${p.root}/.env`;
    const inputs = [...toolTableOf(CLAUDE).tools].map(([tool, entry]) => {
      if (entry.class === 'shell') return [tool, { command: 'cat .env' }] as const;
      return [tool, entry.class === 'write' ? { file_path: path, content: VALUE } : { path }] as const;
    });
    expect(inputs.length).toBeGreaterThan(30);
    const entries = inputs.flatMap(([tool, input], at) => [
      assistantEntry(2 * at + 2, [toolUse(`tu_${at}`, tool, input)], {}, p.root),
      resultEntry(2 * at + 3, `tu_${at}`, VALUE, p.root),
    ]);
    const source = writeSourceFile(folder, 'a.jsonl', jsonl([userEntry(1, 'look around', {}, p.root), ...entries]));
    await captureSession(p, SESSION, { sources: [{ key: 'main', path: source }] });
    const results = storedEvents(p, SESSION).filter(event => event.kind === 'tool_result');
    expect(results).toHaveLength(inputs.length);
    expect(new Set(results.map(event => event.text))).toEqual(new Set([LISTED_FILE_DROP]));
    expect(storeText()).toContain('look around');
    expect(storeText()).not.toContain(VALUE);
  });
});

describe('the attached files of one message', () => {
  const attached = (count: number): string =>
    Array.from({ length: count }, (_, at) => `@src/file-${at}.ts\nInvented content.\n`).join('');
  const judged = (count: number): boolean =>
    withoutListedFiles(attached(count), '/work', /@([^\n]*)\n/gu).includes(LISTED_FILE_DROP);

  it('keeps 1,000 files that are not listed, and cuts from the next one, which is not judged', () => {
    expect([judged(1_000), judged(1_001)]).toEqual([false, true]);
  });
});
