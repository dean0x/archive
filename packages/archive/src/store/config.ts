import { err, ok, parseConfig } from '@internal/contract';
import type { ArchiveConfig, ProjectRef, Result } from '@internal/contract';
import { readJsonRecord } from './jsonl.js';
import { CONFIG_PATH } from './paths.js';

const MAX_CONFIG_BYTES = 4 * 1024;

/**
 * Read the optional `config.json` of the data folder (contract 10). An absent file is the empty configuration. A file
 * that fails its guard or does not parse is an error, never a default, so a bad file never turns a limit off by chance.
 */
export function readConfig(p: ProjectRef): Result<ArchiveConfig> {
  const config = readJsonRecord(p, CONFIG_PATH, MAX_CONFIG_BYTES, parseConfig);
  if (config.ok) return config;
  return config.error.code === 'NOT_FOUND' ? ok({}) : err(config.error.code);
}
