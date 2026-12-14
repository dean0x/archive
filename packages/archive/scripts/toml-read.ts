import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { parse } from 'smol-toml';

export interface UpstreamRule {
  readonly id: string;
  readonly pattern: string;
  readonly target: 'text' | 'path';
  readonly keywords: readonly string[];
  readonly secretGroup: number;
  readonly entropy: number;
}

const MAX_TOML_BYTES = 512 * 1024;
const MAX_RULES = 1024;
const ROOT_FIELDS = new Set(['title', 'minVersion', 'rules', 'allowlist']);
const RULE_FIELDS = new Set(['id', 'description', 'regex', 'path', 'keywords', 'entropy', 'secretGroup', 'allowlists']);
const RULE_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;

function table(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function readRule(value: unknown): Result<UpstreamRule> {
  if (!table(value) || Object.keys(value).some(key => !RULE_FIELDS.has(key))) return err('BAD_INPUT');
  const { id, regex, path, keywords, secretGroup = 0, entropy = 0 } = value;
  if (typeof id !== 'string' || !RULE_ID.test(id)) return err('BAD_INPUT');
  if (typeof secretGroup !== 'number' || !Number.isSafeInteger(secretGroup) || secretGroup < 0) return err('BAD_INPUT');
  if (typeof entropy !== 'number' || !Number.isFinite(entropy) || entropy < 0) return err('BAD_INPUT');
  if (path !== undefined && !nonempty(path)) return err('BAD_INPUT');

  // Archive text has no trusted source path. Apply path-and-text rules to all text.
  if (regex === undefined && nonempty(path) && keywords === undefined && secretGroup === 0 && entropy === 0) {
    return ok({ id, pattern: path, target: 'path', keywords: [], secretGroup, entropy });
  }
  if (!nonempty(regex) || !Array.isArray(keywords) || keywords.length === 0 || !keywords.every(nonempty)) {
    return err('BAD_INPUT');
  }
  const normalized = [...new Set(keywords.map(word => word.toLowerCase()))];
  return ok({ id, pattern: regex, target: 'text', keywords: normalized, secretGroup, entropy });
}

// Adopt smol-toml: active, zero dependencies, BSD-3-Clause, and no known issues in v1.9.1.
// Only this build script imports the parser. Allowlists do not constrain the port.
export function readRules(text: string): Result<readonly UpstreamRule[]> {
  if (Buffer.byteLength(text) > MAX_TOML_BYTES) return err('INPUT_TOO_LARGE');
  let doc: unknown;
  try {
    doc = parse(text);
  } catch {
    return err('BAD_INPUT');
  }
  if (!table(doc) || Object.keys(doc).some(key => !ROOT_FIELDS.has(key))) return err('BAD_INPUT');
  if (!Array.isArray(doc.rules) || doc.rules.length === 0 || doc.rules.length > MAX_RULES) return err('BAD_INPUT');
  const rules: UpstreamRule[] = [];
  const ids = new Set<string>();
  for (const entry of doc.rules) {
    const rule = readRule(entry);
    if (!rule.ok) return rule;
    if (ids.has(rule.value.id)) return err('BAD_INPUT');
    ids.add(rule.value.id);
    rules.push(rule.value);
  }
  return ok(rules);
}
