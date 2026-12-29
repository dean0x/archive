import { normalPath } from './secret-glob.js';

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
// The messages in which Claude Code names a new task. Any text can quote one, so it counts only at the start of a result.
const TASK_MESSAGE = /^\s*(?:Command [^\n]{0,200}?\bID: |Monitor started \(task |Async agent [\s\S]{0,600}?\bagentId: )([\w-]+)/u;
const NOTICE_ID = /<task-id>([^<]*)<\/task-id>/gu;
const OUTPUT_SUFFIX = '.output';
const GENERATED_ID = /^(?=.*\d)(?:[a-z0-9]{9}|[a-z0-9]{17})$/u;
// `$`, `{` and `*` stay in the word, so that a name that the shell completes is not a known task.
const WORD_SEPARATORS = /[\s;&|<>()`"'=\\]+/u;
const GLOB_CHARACTER = /[*?[{]/u;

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

  /** The word, in lower case, names the output file of a task that is a hit or is not known. */
  function namesOutputFile(word: string): boolean {
    if (!word.includes(OUTPUT_SUFFIX) && !word.includes('tasks')) return false;
    const parts = normalPath(word).split('/');
    const name = parts.at(-1) ?? '';
    const inTasks = parts.at(-2) === 'tasks';
    if (!name.endsWith(OUTPUT_SUFFIX)) return inTasks && GLOB_CHARACTER.test(name) && word.includes('claude');
    const id = name.slice(0, -OUTPUT_SUFFIX.length);
    return (inTasks || GENERATED_ID.test(id)) && !isClean(id);
  }

  return {
    learn(text, taskId, hit) {
      const id = taskId ?? TASK_MESSAGE.exec(text)?.[1];
      if (id !== undefined) add(id, hit);
    },
    isDropped(name, input) {
      if (input === undefined) return true;
      if (OUTPUT_TOOLS.has(name)) {
        const ids = Array.from(input.matchAll(ID_FIELD), ([, id = '']) => id);
        if (ids.length === 0 || !ids.every(isClean)) return true;
      }
      return input.toLowerCase().split(/[^\w-]+/u).some(word => tasks.get(word) === true) ||
        input.toLowerCase().split(WORD_SEPARATORS).some(namesOutputFile);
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
