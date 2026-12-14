import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { NAMES, err, ok, parseJson } from '@internal/contract';
import type { HookPayload, Result } from '@internal/contract';
import { readSourceFirstLine } from './fsx.js';

export function firstSourceCwd(payload: HookPayload, configDir?: string): Result<string> {
  const source = payload.transcript_path;
  if (source === undefined || !isAbsolute(source)) return err('NOT_A_PROJECT');
  const config = configDir ?? join(homedir(), NAMES.claudeDir);
  if (!isAbsolute(config)) return err('NOT_A_PROJECT');
  try {
    const configRoot = realpathSync(config);
    const projects = join(configRoot, NAMES.claudeProjectsDir);
    const folder = join(projects, basename(dirname(source)));
    const leaf = `${payload.session_id}${NAMES.jsonlSuffix}`;
    if (source !== join(config, NAMES.claudeProjectsDir, basename(folder), leaf) && source !== join(folder, leaf)) {
      return err('NOT_A_PROJECT');
    }
    if (dirname(folder) !== projects || realpathSync(folder) !== folder) return err('NOT_A_PROJECT');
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
