// One form for the invented sessions of each agent that is read from files of its own, so that one test can go the
// whole way for all of them: a database of Goose, OpenCode or Crush, the documents of Cline and the history of Aider.
import { join } from 'node:path';
import { parseAgentKey } from '@internal/contract';
import type { AgentKey, ProjectRef } from '@internal/contract';
import { AGENT_READERS, LIST_LIMITS } from '../../packages/archive/src/agents/readers.js';
import type { AgentReader } from '../../packages/archive/src/agents/readers.js';
import { readState } from '../../packages/archive/src/store/state.js';
import {
  HISTORY_FILE, aiderAnswer, aiderNotice, aiderPrompt, aiderSession, aiderTokens, writeHistory,
} from './agent-aider.js';
import {
  clineAnswer, clineCall, clinePrompt, clineResult, clineText, writeCline, writeDocument,
} from './agent-cline.js';
import type { Raw } from './agent-cline.js';
import {
  DATABASE_FORMS, crushCall, crushFinish, crushList, crushResult, crushText, inventedCrush, inventedDatabase,
} from './agent-databases.js';
import type { DatabaseForm, InventedCrush, InventedDatabase, Start } from './agent-databases.js';
import { unwrap } from './archive-project.js';

export const AGENT_FORMS = [...DATABASE_FORMS, 'crush', 'cline', 'aider'] as const;
export type AgentForm = (typeof AGENT_FORMS)[number];

export interface InventedAgent {
  readonly agent: AgentKey;
  /** The variables that point the reader at the sessions. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * Add a session of the work folder and give the id that the archive knows it by. Aider has no subagent, and its id
   * comes with its first prompt, so it gives the start time, which its id begins with.
   */
  add(session: string, start: Start): string;
  /** For Aider: the history files that hold the added sessions, from which the reader gives the ids. */
  readonly histories?: () => readonly string[];
  /** A prompt of the person. */
  prompt(session: string, words: string): void;
  answer(session: string, words: string): void;
  /** A text that the program wrote itself, which is stored as a note. */
  note(session: string, words: string): void;
  /** A text that the reader leaves out. */
  dropped(session: string, words: string): void;
  /** The agent reads a file and holds its text: in a tool result, and for Aider in an edit block of an answer. */
  readFile(session: string, file: string, text: string): void;
  /** A shell call with its result. Absent for Aider, which has no tool call. */
  readonly shell?: (session: string, command: string, output: string) => void;
  /** A fork inside one database, as Goose and OpenCode make it. */
  readonly copy?: InventedDatabase['copy'];
}

/** The native id of an added session now. An id of Aider needs the first prompt and the key of the store. */
export function nativeIdOf(p: ProjectRef, db: InventedAgent, added: string): string {
  if (db.histories === undefined) return added;
  const reader = AGENT_READERS.find(one => one.agent === db.agent) as AgentReader;
  const storeKey = Buffer.from(unwrap(readState(p)).hmac_key, 'hex');
  const { sessions } = unwrap(reader.list(db.histories(), LIST_LIMITS, storeKey));
  return sessions.find(session => session.id.startsWith(`${added}/`))?.id ?? added;
}

const key = (name: string): AgentKey => unwrap(parseAgentKey(name));

function withReads(db: InventedDatabase): InventedAgent {
  return { ...db, readFile: (session, file, text) => db.shell(session, `cat ${file}`, text) };
}

/** Each work folder has its own database, and the project list of Crush names them. */
function crushAgent(root: string): InventedAgent {
  const global = join(root, 'global');
  const databases = new Map<string, InventedCrush>();
  const homes = new Map<string, InventedCrush>();
  let calls = 0;
  const of = (session: string): InventedCrush => {
    const found = homes.get(session);
    if (found === undefined) throw new Error('no session');
    return found;
  };
  const shell = (session: string, command: string, output: string): void => {
    const call = `call_${(calls += 1)}`;
    of(session).message(session, 'assistant', [crushCall(call, 'bash', { command }), crushFinish('tool_use')]);
    of(session).message(session, 'tool', [crushResult(call, output)]);
  };
  return {
    agent: key('crush'),
    env: { CRUSH_GLOBAL_DATA: global },
    add(session, { folder, at, parent }) {
      const db = databases.get(folder) ?? inventedCrush(join(folder, '.crush'));
      databases.set(folder, db);
      homes.set(session, db);
      crushList(global, [...databases.keys()].map(path => ({ path, data_dir: join(path, '.crush') })));
      db.session(session, Date.parse(at) / 1000, parent);
      return session;
    },
    note(session, words) {
      of(session).message(session, 'tool', [crushText(words)]);
    },
    dropped(session, words) {
      of(session).message(session, 'assistant', [{ type: 'reasoning', data: { thinking: words } }, crushFinish('end_turn')]);
    },
    prompt(session, words) {
      of(session).message(session, 'user', [crushText(words), crushFinish('stop')]);
    },
    answer(session, words) {
      of(session).message(session, 'assistant', [crushText(words), crushFinish('end_turn')]);
    },
    shell,
    readFile: (session, file, text) => shell(session, `cat ${file}`, text),
  };
}

interface ClineMade {
  readonly id: string;
  readonly start: Start;
  /** The name of the document of a helper, beside the one of its session. */
  readonly helper?: string;
  readonly messages: Raw[];
}

/**
 * Each session has its own folder, and a subagent has one more document in the folder of its session. Two sessions with
 * the same first message id would be copies of each other.
 */
function clineAgent(root: string): InventedAgent {
  const sessions = join(root, 'cline-sessions');
  const made = new Map<string, ClineMade>();
  const of = (session: string): ClineMade => {
    const found = made.get(session);
    if (found === undefined) throw new Error('no session');
    return found;
  };
  function add(session: string, say: (id: string, more: Raw) => readonly Raw[]): void {
    const { id, start, helper, messages } = of(session);
    const ts = Date.parse(start.at) + (messages.length + 1) * 1_000;
    messages.push(...say(`${session}-${messages.length + 1}`, { ts }));
    if (helper === undefined) writeCline(sessions, { id, cwd: start.folder, startedAt: start.at, messages });
    else writeDocument(sessions, { id, messages }, helper);
  }
  const shell = (session: string, command: string, output: string): void => add(session, (id, more) => [
    clineAnswer(id, [clineCall(`call-${id}`, 'run_commands', { commands: [command] })], more),
    { ...more, id: `${id}-result`, role: 'user', content: [clineResult(`call-${id}`, output)] },
  ]);
  return {
    agent: key('cline'),
    env: { CLINE_SESSION_DATA_DIR: sessions },
    add(session, start) {
      if (start.parent !== undefined) {
        const helper = `agent_${made.size}`;
        const { id } = of(start.parent);
        made.set(session, { id, start, helper, messages: [] });
        return `${id}__${helper}`;
      }
      const id = `${Date.parse(start.at)}_${session.replaceAll('_', '')}`;
      made.set(session, { id, start, messages: [] });
      return id;
    },
    note: (session, words) =>
      add(session, (id, more) => [clineAnswer(id, [clineText(words)], { ...more, metadata: { displayRole: 'error' } })]),
    dropped: (session, words) => add(session, (id, more) => [clineAnswer(id, [{ type: 'thinking', thinking: words }], more)]),
    prompt: (session, words) => add(session, (id, more) => [clinePrompt(id, words, more)]),
    answer: (session, words) => add(session, (id, more) => [clineAnswer(id, [clineText(words)], more)]),
    shell,
    readFile: (session, file, text) => shell(session, `cat ${file}`, text),
  };
}

/**
 * Each work folder has one history file, which only grows, so only its latest session takes new text. A start line has
 * no zone: a test that uses it sets `TZ` to UTC. Each session starts one second later than the one before it.
 */
function aiderAgent(): InventedAgent {
  const folders = new Map<string, string>();
  const latest = new Map<string, string>();
  let started = 0;
  const write = (session: string, text: string): void => {
    const folder = folders.get(session);
    if (folder === undefined || latest.get(folder) !== session) throw new Error('not the latest session of its file');
    writeHistory(folder, text);
  };
  const answer = (session: string, words: string): void => write(session, `${aiderAnswer(words)}${aiderTokens()}`);
  return {
    agent: key('aider'),
    env: {},
    // A note of Aider is a line of its own form. Each other notice is left out.
    note: (session, words) => write(session, aiderNotice(`Commit 1a2b3c4 ${words}`)),
    dropped: (session, words) => write(session, aiderNotice(words)),
    add(session, { folder, at, parent }) {
      if (parent !== undefined) throw new Error('Aider has no subagent');
      const stamp = new Date(Date.parse(at) + (started += 1) * 1_000).toISOString().slice(0, 19).replace('T', ' ');
      folders.set(session, folder);
      latest.set(folder, session);
      writeHistory(folder, aiderSession([], stamp));
      return stamp;
    },
    histories: () => [...latest.keys()].map(folder => join(folder, HISTORY_FILE)),
    prompt: (session, words) => write(session, aiderPrompt(words)),
    answer,
    readFile: (session, file, text) => answer(session, `${file}\n\`\`\`\n${text}\n\`\`\``),
  };
}

/** The sessions of one agent, with none yet. `root` is a folder outside the project. */
export function inventedAgent(form: AgentForm, root: string): InventedAgent {
  switch (form) {
    case 'crush': return crushAgent(root);
    case 'cline': return clineAgent(root);
    case 'aider': return aiderAgent();
    default: return withReads(inventedDatabase(form satisfies DatabaseForm, root));
  }
}
