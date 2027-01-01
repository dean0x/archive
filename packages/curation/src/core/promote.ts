import { ok } from '@internal/contract';
import { curationErr } from './errors.js';
import type { CurationResult } from './errors.js';
import { checkTransition } from './rules.js';
import type { RuleItem } from './rules.js';
import { containsSecret, parseBody, parseLine, parseTitle, parseWhy } from './text.js';
import type { SecretScan } from './text.js';

/** The part of an item that a promotion reads. */
export type PromotionItem = Pick<RuleItem, 'state' | 'fields'>;
/** The SHA-256 of the bytes, as 64 lower-case hex digits. The shell injects it, so core needs no `node:crypto`. */
export type Sha256 = (bytes: Uint8Array) => string;

/**
 * Why a recorded promotion cannot finish. A conflict changes no file and no row: the user decides.
 * `stale`: the item, its revision or the install generation changed after the intent was recorded.
 * `content`: the skill that the item gives now is not the skill that the intent recorded.
 * `missing`: the recorded folder is gone. `identity`: the folder at the path is not the recorded folder.
 * `foreign`: the folder holds an entry other than the one intended `SKILL.md`, or that file has other bytes.
 */
export type ConflictReason = 'stale' | 'content' | 'missing' | 'identity' | 'foreign';

export interface SkillPlan {
  /** The folder name of the skill and its `name` value. */
  readonly slug: string;
  readonly text: string;
  /** The UTF-8 bytes of `text`: the bytes to write and to verify. */
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** The store keeps the slug in a column of at most 63 characters, so a derived slug stops there. */
const MAX_SLUG_CHARS = 63;
const DIGEST = /^[0-9a-f]{64}$/u;
/** A skill fills `$ARGUMENTS`, `$1`, `$name`, `${...}` and `$(...)` before the model reads it. */
const PLACEHOLDER = /\$[A-Za-z0-9_{(]/u;
/** A skill runs a line that starts with `!` as a shell command. */
const COMMAND_LINE = /^[ \t]*!/mu;
const ENCODER = new TextEncoder();

/** Derive the slug from the title: ASCII letters and digits, with single hyphens between words. */
export function deriveSlug(title: string): CurationResult<string> {
  const slug = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
    .slice(0, MAX_SLUG_CHARS).replace(/-+$/u, '');
  return SLUG.test(slug) ? ok(slug) : curationErr('CURATION_TEXT');
}

/** The checks run on the compatibility form, so a full-width mark does not hide a skill command or placeholder. */
function usesSkillSyntax(text: string): boolean {
  const check = text.normalize('NFKC');
  return check.includes('`') || COMMAND_LINE.test(check) || PLACEHOLDER.test(check);
}

function digestOf(sha256: Sha256, bytes: Uint8Array): CurationResult<string> {
  try {
    const digest: unknown = sha256(bytes);
    return typeof digest === 'string' && DIGEST.test(digest) ? ok(digest) : curationErr('CURATION_SCHEMA');
  } catch {
    return curationErr('CURATION_SCHEMA');
  }
}

/**
 * Build the skill of an active item: its slug, the `SKILL.md` text with a frontmatter of `name` and `description`
 * only, the final bytes and their digest. The curator schema has no promote delta, so only a user command reaches
 * this function. Each field passes the write-path content filter again and the secret scan, and so does the final
 * text. A scan that fails counts as a hit. Text that a skill would run or fill is refused: a backtick, a line that
 * starts with `!` and a `$` placeholder.
 */
export function planPromotion(
  item: PromotionItem, scanSecrets: SecretScan, sha256: Sha256,
): CurationResult<SkillPlan> {
  if (item.fields.type === 'wish') return curationErr('CURATION_TRANSITION');
  const moved = checkTransition(item.state, 'promoted');
  if (!moved.ok) return moved;
  const title = parseTitle(item.fields.title);
  if (!title.ok) return title;
  const line = parseLine(item.fields.line);
  if (!line.ok) return line;
  const body = parseBody(item.fields.body);
  if (!body.ok) return body;
  const why = parseWhy(item.fields.why);
  if (!why.ok) return why;
  const slug = deriveSlug(title.value);
  if (!slug.ok) return slug;

  // JSON strings are valid YAML scalars, so a colon, a quote or a number-like name cannot change the frontmatter.
  const text = [
    '---', `name: ${JSON.stringify(slug.value)}`, `description: ${JSON.stringify(line.value)}`, '---', '',
    `# ${title.value}`, '', body.value, '', `Why: ${why.value}`, '',
  ].join('\n');
  if (usesSkillSyntax(text)) return curationErr('CURATION_TEXT');
  const scanned = [title.value, line.value, body.value, why.value, text];
  if (scanned.some(part => containsSecret(scanSecrets, part))) return curationErr('CURATION_TEXT');

  const bytes = ENCODER.encode(text);
  const digest = digestOf(sha256, bytes);
  return digest.ok ? ok({ slug: slug.value, text, bytes, sha256: digest.value }) : digest;
}
