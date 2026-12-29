import { normalPath, withoutJsonEscapes } from './secret-glob.js';

/**
 * Rule 7 for a command that goes on in the background. Its first result names a task, and its output comes back later:
 * by a tool that takes the task id, by the output file of the task, or in a notice. This module binds that later text
 * to the command by the task id. The output of a task that is not known is dropped, because its command can not be judged.
 */

/** The tasks that a source file keeps between captures. The output of an older task is then dropped as not known. */
export const MAX_TASKS = 500;

// The tasks share `open_tool_pairs` with the open tool uses. This prefix sets them apart.
const TASK_PREFIX = 'task:';
const OUTPUT_TOOLS: ReadonlySet<string> = new Set(['BashOutput', 'TaskOutput', 'AgentOutputTool']);
const ID_FIELD = /"(?:bash_id|shell_id|task_id|agent_?id)":"([^"\\]*)"/giu;
// The messages in which Claude Code names a new task. Any text can quote one, so only the start and the end of a result count.
const TASK_MESSAGE = /^\s*(?:Command [^\n]{0,200}?\bID: |Monitor started \(task |Async agent [\s\S]{0,600}?\bagentId: )([\w-]+)/u;
const FOLDER_NOTE = 'Session cwd ';
const MESSAGE_CHARS = 2_000;
const NOTICE_ID = /<task-id>([^<]*)<\/task-id>/gu;
const OUTPUT_SUFFIX = '.output';
// The ids that Claude Code makes for a command, a monitor, a workflow and an agent.
const GENERATED_ID = /^(?:[abmw][a-z0-9]{8}|a[a-z0-9]{16})$/u;
// The folder of Claude Code for temporary files. It holds the folder with the output files.
const TEMP_FOLDER = /^claude(?:-\d+)?$/u;
const TASKS_FOLDER = 'tasks';
// `$`, `{` and `*` stay in the word, so that a name that the shell completes is not a known task.
const WORD_SEPARATORS = /[\s;&|<>()`"'=\\]+/u;
const COMPLETED_NAME = /[^\w-]/u;

export interface LateOutput {
  /** Take the task that a tool result starts. `taskId` is the id that the entry holds apart from the text. */
  learn(text: string, taskId: string | undefined, hit: boolean): void;
  /** True if a tool use can bring back output that must be dropped. `input` is its input as JSON. */
  isDropped(name: string, input: string | undefined): boolean;
  /** True if a notice of a task must be dropped. */
  isDroppedNotice(text: string): boolean;
  /** The entries for `open_tool_pairs`: each hit first, then the newest other tasks. */
  snapshot(): Readonly<Record<string, boolean>>;
}

/** The id of the task that a result starts. The message can stand after the first output of the command. */
function startedTask(text: string): string | undefined {
  const lines = text.slice(-MESSAGE_CHARS).split('\n').filter(line => line.trim() !== '');
  if (lines.at(-1)?.startsWith(FOLDER_NOTE) === true) lines.pop();
  return (TASK_MESSAGE.exec(text) ?? TASK_MESSAGE.exec(lines.at(-1) ?? ''))?.[1];
}

export const isTaskKey = (key: string): boolean => key.startsWith(TASK_PREFIX);

/** `stored` is the `open_tool_pairs` of the last capture. */
export function createLateOutput(stored: Readonly<Record<string, boolean>>): LateOutput {
  // By task id in lower case. The value is true if the output of the task must be dropped.
  const tasks = new Map(Object.entries(stored).filter(([key]) => isTaskKey(key))
    .map(([key, hit]): [string, boolean] => [key.slice(TASK_PREFIX.length), hit]));
  const isClean = (id: string): boolean => tasks.get(id.toLowerCase()) === false;

  function add(id: string, hit: boolean): void {
    const key = id.toLowerCase();
    tasks.set(key, hit || tasks.get(key) === true);
  }

  /** The word, in lower case, names the output file of a task that is a hit or is not known, or the folder of these files. */
  function namesOutput(word: string): boolean {
    if (!word.includes(OUTPUT_SUFFIX) && !word.includes(TASKS_FOLDER)) return false;
    const parts = normalPath(word).split('/');
    const name = parts.at(-1) ?? '';
    const inTasks = parts.at(-2) === TASKS_FOLDER;
    const inTemp = parts.some(part => TEMP_FOLDER.test(part));
    // A call can read every file of the folder.
    if (inTemp && name === TASKS_FOLDER) return true;
    if (!name.endsWith(OUTPUT_SUFFIX)) return inTemp && inTasks && COMPLETED_NAME.test(name);
    const id = name.slice(0, -OUTPUT_SUFFIX.length);
    if (inTasks && (inTemp || COMPLETED_NAME.test(id))) return !isClean(id);
    return GENERATED_ID.test(id) && (inTasks || /\d/u.test(id)) && !isClean(id);
  }

  return {
    learn(text, taskId, hit) {
      const id = taskId ?? startedTask(text);
      if (id !== undefined) add(id, hit);
    },
    isDropped(name, input) {
      if (input === undefined) return true;
      if (OUTPUT_TOOLS.has(name)) {
        const ids = Array.from(input.matchAll(ID_FIELD), ([, id = '']) => id);
        if (ids.length === 0 || !ids.every(isClean)) return true;
      }
      const text = withoutJsonEscapes(input).toLowerCase();
      return text.split(/[^\w-]+/u).some(word => tasks.get(word) === true) || text.split(WORD_SEPARATORS).some(namesOutput);
    },
    isDroppedNotice(text) {
      if (!text.includes('<task-notification>')) return false;
      const ids = Array.from(text.matchAll(NOTICE_ID), ([, id = '']) => id.trim().toLowerCase());
      return ids.some(id => tasks.get(id) === true) || (text.includes('<event>') && !(ids.length > 0 && ids.every(isClean)));
    },
    snapshot() {
      const all = [...tasks];
      const hits = all.filter(([, hit]) => hit).slice(-MAX_TASKS);
      const room = MAX_TASKS - hits.length;
      const others = all.filter(([, hit]) => !hit);
      const kept = [...hits, ...others.slice(Math.max(0, others.length - room))];
      return Object.fromEntries(kept.map(([id, hit]) => [`${TASK_PREFIX}${id}`, hit]));
    },
  };
}
