import { NAMES } from '@internal/contract';
import { activeVariables } from './table.js';
import type { AgentRow, AgentTable } from './table.js';

export interface SettingsPaths {
  /** The variable that names the settings folder. An empty value is a bad one. */
  readonly variable?: string;
  /** With this variable set, there is no proven place for the entry. */
  readonly unproven?: string;
  /** The first variable that is set and not empty wins. */
  readonly moves?: readonly { readonly variable: string; readonly below: string }[];
  /** Variables for other settings files that the agent can change. */
  readonly checks?: readonly string[];
}

export const XDG_CONFIG_HOME = 'XDG_CONFIG_HOME';
export const GOOSE_PLUGIN = '.agents/plugins/archive';

/** The path variables that the entry table uses. This table can also load in a hook. */
export const SETTINGS_PATHS = {
  codex: { variable: NAMES.codexHomeEnv },
  opencode: { moves: [
    { variable: 'OPENCODE_CONFIG_DIR', below: '' }, { variable: XDG_CONFIG_HOME, below: 'opencode' },
  ] },
  goose: {
    moves: [{ variable: 'GOOSE_PATH_ROOT', below: GOOSE_PLUGIN }], checks: [XDG_CONFIG_HOME],
  },
  pi: { variable: 'PI_CODING_AGENT_DIR' },
  'kimi-code': { variable: 'KIMI_CODE_HOME' },
  'qwen-code': { variable: 'QWEN_HOME' },
  'gemini-cli': { moves: [{ variable: 'GEMINI_CLI_HOME', below: '.gemini' }] },
  crush: { moves: [
    { variable: 'CRUSH_GLOBAL_CONFIG', below: '' }, { variable: XDG_CONFIG_HOME, below: 'crush' },
  ] },
} as const satisfies Readonly<Partial<Record<AgentRow['key'], SettingsPaths>>>;

/** Settings variables that do not already go to the worker with the session places. */
export function settingsOnlyVariables(table: AgentTable): readonly string[] {
  const paths: Readonly<Partial<Record<AgentRow['key'], SettingsPaths>>> = SETTINGS_PATHS;
  const sessions = new Set(activeVariables(table));
  const settings = table.filter(row => row.active).flatMap(({ key }) => {
    const path = paths[key];
    if (path === undefined) return [];
    return [path.variable, path.unproven, ...path.moves?.map(move => move.variable) ?? [], ...path.checks ?? []];
  });
  return [...new Set(settings.filter((name): name is string => name !== undefined && !sessions.has(name)))];
}

/** Transport a settings-only path without changing the environment of Git. */
export const settingEnvKey = (name: string): string => `ARCHIVE_SETTING_${name}`;
