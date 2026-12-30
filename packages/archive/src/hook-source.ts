import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { NAMES, err, ok, parseJson, parseSessionId } from '@internal/contract';
import type { HookPayload, Result } from '@internal/contract';
import { readSourceFirstLine } from './fsx.js';

/** The default config folder of Claude Code. */
const defaultConfig = (): string => join(homedir(), NAMES.claudeDir);

/** A transcript path that has the form `<config>/projects/<folder>/<file>`. */
interface ProjectsWay {
  readonly folder: string;
  /** The `projects` folder with the links of the config folder resolved. Undefined: the config folder does not resolve. */
  readonly projects: string | undefined;
}

/**
 * The way to a transcript, for a config folder as it is written or with its links resolved. Only text is compared, and
 * only the config folder is resolved. The Unicode form of an accent does not count, because one program can write the same
 * folder in another form. A relative config folder has no way.
 */
function projectsWay(source: string, config: string): ProjectsWay | undefined {
  if (!isAbsolute(config)) return undefined;
  let projects: string | undefined;
  try {
    projects = join(realpathSync(config), NAMES.claudeProjectsDir);
  } catch {
    // The written form still compares.
    projects = undefined;
  }
  const folder = basename(dirname(source));
  const file = basename(source);
  const found = [join(config, NAMES.claudeProjectsDir), projects]
    .some(place => place !== undefined && source.normalize() === join(place, folder, file).normalize());
  return found ? { folder, projects } : undefined;
}

/** A session file of Claude Code is `<UUID>.jsonl` in a project folder. */
function isSessionFile(source: string, configDir: string | undefined): boolean {
  const file = basename(source);
  if (!file.endsWith(NAMES.jsonlSuffix) || !parseSessionId(file.slice(0, -NAMES.jsonlSuffix.length)).ok) return false;
  // An empty CLAUDE_CONFIG_DIR counts as absent, as it does for the reader of the transcripts.
  return projectsWay(source, configDir === undefined || configDir === '' ? defaultConfig() : configDir) !== undefined;
}

/** What the `transcript_path` of a hook payload says about the program that ran the hook. */
export type SessionPath =
  | { readonly kind: 'claude-code' | 'other' }
  /** No path. `rest` is the payload without the field. */
  | { readonly kind: 'absent'; readonly rest: object };

/**
 * Other programs also run the hooks in the settings of Claude Code. Only the path of a session file in the config folder
 * proves Claude Code. No file is opened, and the file does not have to exist. `BAD_INPUT`: the input is no JSON object.
 */
export function checkSessionPath(input: unknown, configDir?: string): Result<SessionPath> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return err('BAD_INPUT');
    const { transcript_path: source, ...rest }: Readonly<Record<string, unknown>> = { ...input };
    if (source === undefined || source === null) return ok({ kind: 'absent', rest });
    return ok({ kind: typeof source === 'string' && isSessionFile(source, configDir) ? 'claude-code' : 'other' });
  } catch {
    return err('BAD_INPUT');
  }
}

/** The `cwd` of the transcript of the session. It reads the file, so its rules are stricter than those of the check. */
export function firstSourceCwd(payload: HookPayload, configDir?: string): Result<string> {
  const source = payload.transcript_path;
  const leaf = `${payload.session_id}${NAMES.jsonlSuffix}`;
  if (source === undefined || basename(source) !== leaf) return err('NOT_A_PROJECT');
  try {
    const way = projectsWay(source, configDir ?? defaultConfig());
    if (way?.projects === undefined) return err('NOT_A_PROJECT');
    const folder = join(way.projects, way.folder);
    if (dirname(folder) !== way.projects || realpathSync(folder) !== folder) return err('NOT_A_PROJECT');
    const line = readSourceFirstLine(join(folder, leaf));
    if (!line.ok) return line;
    const entry = parseJson(line.value);
    if (!entry.ok || typeof entry.value !== 'object' || entry.value === null ||
        !Object.hasOwn(entry.value, 'cwd') || !('cwd' in entry.value) || typeof entry.value.cwd !== 'string') {
      return err('BAD_INPUT');
    }
    return ok(entry.value.cwd);
  } catch {
    return err('NOT_A_PROJECT');
  }
}
