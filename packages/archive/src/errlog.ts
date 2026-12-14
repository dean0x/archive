import { join } from 'node:path';
import { ERROR_CODES, NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { atomicWrite, readPrivate } from './fsx.js';
import { checkWriterFiles, guardPath } from './guards.js';
import { recheckProject } from './project.js';

export const ERROR_LOG_CAP = 64 * 1024;
const CODES: ReadonlySet<unknown> = new Set(ERROR_CODES);

function encode(input: unknown): Result<Buffer> {
  try {
    if (typeof input !== 'object' || input === null || !('code' in input)) return err('BAD_INPUT');
    const { code } = input;
    if (!CODES.has(code)) return err('BAD_INPUT');
    const id = 'sessionId' in input ? input.sessionId : undefined;
    const seq = 'seq' in input ? input.seq : undefined;
    const session = id === undefined ? ok(undefined) : parseSessionId(id);
    if (!session.ok || (seq !== undefined && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0))) {
      return err('BAD_INPUT');
    }
    return ok(Buffer.from(`${JSON.stringify({ code, sessionId: session.value, seq })}\n`));
  } catch {
    return err('BAD_INPUT');
  }
}

export function logError(p: ProjectRef, input: unknown): Result<void> {
  return logHookError(p, input, NAMES.archiveDir);
}

export function logHookError(p: ProjectRef, input: unknown, name: typeof NAMES.archiveDir | typeof NAMES.curationDir): Result<void> {
  if (name !== NAMES.archiveDir && name !== NAMES.curationDir) return err('BAD_INPUT');
  const line = encode(input);
  if (!line.ok) return line;
  const project = recheckProject(p);
  if (!project.ok) return project;
  const writers = checkWriterFiles(p);
  if (!writers.ok) return writers;
  const relative = join(NAMES.dataDir, name, NAMES.errorLog);
  const guarded = guardPath(p, relative, 'write');
  if (!guarded.ok) return guarded;
  const path = join(p.root, relative);
  const prior = readPrivate(path, ERROR_LOG_CAP);
  if (!prior.ok) {
    if (prior.error.code === 'INPUT_TOO_LARGE') return ok(undefined);
    return prior.error.code === 'NOT_FOUND' ? atomicWrite(path, line.value) : prior;
  }
  if (prior.value.length + line.value.length > ERROR_LOG_CAP) return ok(undefined);
  return atomicWrite(path, Buffer.concat([prior.value, line.value]));
}
