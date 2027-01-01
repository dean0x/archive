import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { planPromotion } from '../core/promote.js';
import type { ConflictReason, Sha256, SkillPlan } from '../core/promote.js';
import { STORED_SLUG, skillPathOf, slugOfSkillPath } from '../core/purge.js';
import type { SkillBase } from '../core/purge.js';
import type { SecondSkill } from '../core/report.js';
import { parseItemId } from '../core/schema.js';
import type { ItemId, ItemRef } from '../core/schema.js';
import { withTx } from './db.js';
import type { ReadTx, Store, StoreDeadline } from './db.js';
import {
  chainPath, createUserDirectory, createUserFile, inspectUserChain, listUserDirectory, readUserFile, syncDirectory,
  syncUserFile,
} from './fsguard.js';
import type { ChainPart, FileIdentity } from './fsguard.js';
import type { ArchivePort } from './ports.js';
import { withStore } from './purge.js';
import type { PurgeEnv } from './purge-tx.js';
import { damaged, int, text } from './rows.js';
import { confirmItemRef, guardedWrite, hasPendingPurge, loadItems, readIdentity, userMutationIn } from './store.js';
import type { StoredItem, WriteGuard } from './store.js';

const SKILL_FILE = 'SKILL.md';
const FOLDER_MODE = 0o755;
const FILE_MODE = 0o644;
/** The folder of a recorded promotion holds the skill file and nothing else. A longer listing is foreign. */
const MAX_FOLDER_ENTRIES = 16;

export interface PromoteEnv extends PurgeEnv {
  readonly archive: Pick<ArchivePort, 'checkClaudeDir' | 'guardPath' | 'scanSecrets'>;
  /** The SHA-256 of the skill bytes. The default is `node:crypto`. */
  readonly sha256?: Sha256;
}

export type PromotionOutcome =
  | {
    readonly kind: 'promoted';
    readonly slug: string;
    /** The skill file, relative to the project root. */
    readonly path: string;
    /** The full text of the skill file, for printing. */
    readonly text: string;
    readonly second: SecondSkill;
  }
  | { readonly kind: 'conflict'; readonly reason: ConflictReason; readonly path: string };

/** The result of a recovery: a promotion outcome, or `none` when the item has no recorded promotion to finish. */
export type RecoveryOutcome = PromotionOutcome | { readonly kind: 'none' };

interface Intent {
  readonly slug: string;
  readonly folderDev: string;
  readonly folderIno: string;
  readonly itemRevision: number;
  readonly generation: number;
  readonly contentSha: string;
}

const sha256Of: Sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** The folders of one skill, in the folder of Claude Code or in the one of other agents. */
function chainOf(base: SkillBase, slug: string): readonly ChainPart[] {
  return [
    { name: base, kind: 'directory' }, { name: NAMES.skillsDir, kind: 'directory' }, { name: slug, kind: 'directory' },
  ];
}

const skillFolder = (root: string, base: SkillBase, slug: string): string => chainPath(root, chainOf(base, slug));

function readIntent(tx: ReadTx, itemId: ItemId): ShellResult<Intent | undefined> {
  const row = tx.get(`SELECT slug, folder_dev, folder_ino, item_revision, generation, content_sha
    FROM promotion_intents WHERE item_id = ?`, itemId);
  if (row === undefined) return ok(undefined);
  const slug = text(row, 'slug');
  const folderDev = text(row, 'folder_dev');
  const folderIno = text(row, 'folder_ino');
  const itemRevision = int(row, 'item_revision');
  const generation = int(row, 'generation');
  const contentSha = text(row, 'content_sha');
  if (slug === undefined || !STORED_SLUG.test(slug) || folderDev === undefined || folderIno === undefined ||
    itemRevision === undefined || generation === undefined || contentSha === undefined) {
    return damaged();
  }
  return ok({ slug, folderDev, folderIno, itemRevision, generation, contentSha });
}

function loadItem(tx: ReadTx, itemId: ItemId): ShellResult<StoredItem | undefined> {
  const loaded = loadItems(tx, 'i.id = ?', [itemId]);
  return loaded.ok ? ok(loaded.value[0]) : loaded;
}

interface Start {
  readonly generation: number;
  readonly item: StoredItem;
  readonly hasIntent: boolean;
}

/** One read: the identity, the item and whether a promotion of it is recorded. A disabled identity or a pending purge refuses. */
function readStart(store: Store, deadline: StoreDeadline, itemId: ItemId): ShellResult<Start> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    if (!identity.value.enabled) return err('NOT_ACTIVE');
    if (hasPendingPurge(tx)) return curationErr('CURATION_PURGE_PENDING');
    const item = loadItem(tx, itemId);
    if (!item.ok) return item;
    if (item.value === undefined) return err('NOT_FOUND');
    if (item.value.state !== 'active') return curationErr('CURATION_TRANSITION');
    const intent = readIntent(tx, itemId);
    if (!intent.ok) return intent;
    return ok({ generation: identity.value.generation, item: item.value, hasIntent: intent.value !== undefined });
  });
}

/**
 * Make the folder of the agent and its folder of skills, each only when the chain check found it absent. `found` is
 * the result of that check: the root first, then one entry for each part.
 */
function makeParents(root: string, parts: readonly ChainPart[], found: readonly unknown[]): Result<void> {
  for (const depth of [1, 2]) {
    if (found[depth] !== undefined) continue;
    const made = createUserDirectory(chainPath(root, parts.slice(0, depth)), FOLDER_MODE);
    if (!made.ok) return made;
  }
  return ok(undefined);
}

/**
 * Hold 1 of a promotion, in one short writer transaction. The guard rechecks the identity, the enabled state, the
 * install generation and the pending purges, and the item must still be the active item at the revision that was
 * planned. The paths pass `checkClaudeDir` and the chain guard, and the target must be absent. Missing parents
 * and the target are made with plain `mkdir`, so a path that exists is refused. The folder identity, the digest
 * and the item revision are recorded before the transaction commits.
 */
function recordFolder(
  store: Store, p: ProjectRef, start: Start, plan: SkillPlan, env: PromoteEnv, deadline: StoreDeadline, ref: ItemRef,
): ShellResult<void> {
  const guard: WriteGuard = { generation: start.generation, noPendingPurge: true };
  return guardedWrite(store, { deadline, guard }, (tx, identity) => {
    const confirmed = confirmItemRef(tx, ref, start.item.id);
    if (!confirmed.ok) return confirmed;
    const item = loadItem(tx, start.item.id);
    if (!item.ok) return item;
    if (item.value === undefined) return err('NOT_FOUND');
    if (item.value.state !== 'active' || item.value.revision !== start.item.revision) return curationErr('CURATION_STALE');
    const known = readIntent(tx, start.item.id);
    if (!known.ok) return known;
    if (known.value !== undefined) return err('CONCURRENT_CHANGE');
    const claude = env.archive.checkClaudeDir(p.root);
    if (!claude.ok) return claude;
    const parts = chainOf(NAMES.claudeDir, plan.slug);
    const chain = inspectUserChain(p.root, parts);
    if (!chain.ok) return chain;
    if (chain.value[3] !== undefined) return err('CONCURRENT_CHANGE');
    const parents = makeParents(p.root, parts, chain.value);
    if (!parents.ok) return parents;
    const folder = createUserDirectory(chainPath(p.root, parts), FOLDER_MODE);
    if (!folder.ok) return folder;
    tx.run(`INSERT INTO promotion_intents (item_id, slug, folder_dev, folder_ino, item_revision, generation, content_sha,
      created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    start.item.id, plan.slug, folder.value.dev.toString(), folder.value.ino.toString(), start.item.revision,
    identity.generation, plan.sha256, env.now());
    return ok(undefined);
  });
}

type Published = { readonly conflict: ConflictReason } | { readonly fileId: FileIdentity };

/**
 * Prove the recorded folder and its content. The folder must be the recorded one by device and inode, and hold
 * exactly the one intended `SKILL.md`, a regular file with the intended bytes. Any other state is a conflict.
 */
function checkPublished(p: ProjectRef, row: Intent, plan: SkillPlan): Published {
  const chain = inspectUserChain(p.root, chainOf(NAMES.claudeDir, row.slug));
  if (!chain.ok) return { conflict: 'identity' };
  const folder = chain.value[3];
  if (folder === undefined) return { conflict: 'missing' };
  if (folder.dev.toString() !== row.folderDev || folder.ino.toString() !== row.folderIno) return { conflict: 'identity' };
  const path = skillFolder(p.root, NAMES.claudeDir, row.slug);
  const names = listUserDirectory(path, folder, MAX_FOLDER_ENTRIES);
  if (!names.ok || names.value.length !== 1 || names.value[0] !== SKILL_FILE) return { conflict: 'foreign' };
  const read = readUserFile(join(path, SKILL_FILE), plan.bytes.length);
  if (!read.ok || !read.value.bytes.equals(plan.bytes)) return { conflict: 'foreign' };
  return { fileId: read.value.stat };
}

type Examined =
  /** The item is promoted already: the recorded promotion is finished. */
  | { readonly kind: 'done' }
  | { readonly kind: 'conflict'; readonly reason: ConflictReason }
  /** The item, the skill and the folder agree. An empty `names` means that the file is still to be made; otherwise the folder holds the intended file. */
  | { readonly kind: 'ready'; readonly plan: SkillPlan; readonly names: readonly string[] };

/**
 * The checks that come before any write of a recorded promotion, and nothing else: they read the item, the settings
 * guard and the folder, and change no file and no row. The item must be the active item at the recorded revision and
 * generation, the skill that it gives must be the recorded one, and the folder must be the recorded folder.
 */
function examineIntent(
  tx: ReadTx, p: ProjectRef, itemId: ItemId, row: Intent, generation: number, env: PromoteEnv,
): ShellResult<Examined> {
  const conflict = (reason: ConflictReason): ShellResult<Examined> => ok({ kind: 'conflict', reason });
  const item = loadItem(tx, itemId);
  if (!item.ok) return item;
  if (item.value === undefined) return conflict('stale');
  if (item.value.state === 'promoted') return ok({ kind: 'done' });
  if (item.value.state !== 'active' || item.value.revision !== row.itemRevision || row.generation !== generation) {
    return conflict('stale');
  }
  const plan = planPromotion(item.value, env.archive.scanSecrets, env.sha256 ?? sha256Of);
  if (!plan.ok) return plan;
  if (plan.value.slug !== row.slug || plan.value.sha256 !== row.contentSha) return conflict('content');
  const claude = env.archive.checkClaudeDir(p.root);
  if (!claude.ok) return claude;
  const chain = inspectUserChain(p.root, chainOf(NAMES.claudeDir, row.slug));
  if (!chain.ok) return conflict('identity');
  const folder = chain.value[3];
  if (folder === undefined) return conflict('missing');
  if (folder.dev.toString() !== row.folderDev || folder.ino.toString() !== row.folderIno) return conflict('identity');
  const names = listUserDirectory(skillFolder(p.root, NAMES.claudeDir, row.slug), folder, MAX_FOLDER_ENTRIES);
  if (!names.ok) return conflict('foreign');
  if (names.value.length > 0) {
    const published = checkPublished(p, row, plan.value);
    if ('conflict' in published) return conflict(published.conflict);
  }
  return ok({ kind: 'ready', plan: plan.value, names: names.value });
}

function syncPublished(p: ProjectRef, base: SkillBase, slug: string, fileId: FileIdentity): Result<void> {
  const parts = chainOf(base, slug);
  const synced = syncUserFile(join(chainPath(p.root, parts), SKILL_FILE), fileId);
  if (!synced.ok) return synced;
  // The file, then the folder that names it, then each parent that names a folder that this call may have made. The
  // last one, with no part, is the root.
  for (const depth of [3, 2, 1, 0]) {
    const done = syncDirectory(chainPath(p.root, parts.slice(0, depth)));
    if (!done.ok) return done;
  }
  return ok(undefined);
}

/**
 * True when the last part of the chain is a safe entry of the user of the other kind: a file where a folder is
 * wanted, or a folder where the file is. That is content of the user. A link or an unsafe part is not.
 */
function isOtherKind(root: string, parts: readonly ChainPart[]): boolean {
  const flipped = parts.map((part, at): ChainPart =>
    (at < parts.length - 1 ? part : { name: part.name, kind: part.kind === 'file' ? 'directory' : 'file' }));
  const found = inspectUserChain(root, flipped);
  return found.ok && found.value[parts.length] !== undefined;
}

/**
 * Put the bytes of a skill at the second path, where nothing of the user is in the way. It makes the folders that are
 * absent with a plain `mkdir` and the file with an exclusive no-follow create, and syncs them. A file with the same
 * bytes is kept as it is. It overwrites, renames and deletes nothing, except a file that this call made and could not
 * write in full. `kept`: the folder holds other content.
 */
function writeSecondFile(p: ProjectRef, slug: string, bytes: Uint8Array): Result<'written' | 'kept'> {
  const base = NAMES.agentsDir;
  const folderParts = chainOf(base, slug);
  const chain = inspectUserChain(p.root, folderParts);
  if (!chain.ok) return isOtherKind(p.root, folderParts) ? ok('kept') : chain;
  const folder = chain.value[3];
  const path = chainPath(p.root, folderParts);
  const file = join(path, SKILL_FILE);
  if (folder === undefined) {
    const parents = makeParents(p.root, folderParts, chain.value);
    if (!parents.ok) return parents;
    const made = createUserDirectory(path, FOLDER_MODE);
    if (!made.ok) return made;
  } else {
    const fileParts: readonly ChainPart[] = [...folderParts, { name: SKILL_FILE, kind: 'file' }];
    const inside = inspectUserChain(p.root, fileParts);
    if (!inside.ok) return isOtherKind(p.root, fileParts) ? ok('kept') : inside;
    if (inside.value[4] !== undefined) {
      const read = readUserFile(file, bytes.length);
      if (!read.ok) return read.error.code === 'INPUT_TOO_LARGE' ? ok('kept') : read;
      if (!read.value.bytes.equals(bytes)) return ok('kept');
      // A call that stopped can have left a file that is not synced yet.
      const synced = syncPublished(p, base, slug, read.value.stat);
      return synced.ok ? ok('written') : synced;
    }
    const names = listUserDirectory(path, folder, MAX_FOLDER_ENTRIES);
    if (!names.ok) return names.error.code === 'INPUT_TOO_LARGE' ? ok('kept') : names;
    if (names.value.length > 0) return ok('kept');
  }
  const created = createUserFile(file, bytes, FILE_MODE, 'discard', 'sync');
  if (!created.ok) return created;
  const synced = syncPublished(p, base, slug, created.value);
  return synced.ok ? ok('written') : synced;
}

/** The second skill file as data for the report. A failure is a fact of the report and never of the promotion. */
function writeSecond(p: ProjectRef, slug: string, bytes: Uint8Array): SecondSkill {
  const path = skillPathOf(NAMES.agentsDir, slug);
  const result = writeSecondFile(p, slug, bytes);
  return result.ok ? { state: result.value, path } : { state: 'failed', path, code: result.error.code };
}

/**
 * The second skill files that are there for the kept paths of promoted skills, each one time. The look follows no link
 * and changes nothing. A path of another form gives none.
 */
export function secondSkillFiles(p: ProjectRef, keptPaths: readonly string[]): readonly string[] {
  const found = keptPaths.flatMap(path => {
    const slug = slugOfSkillPath(path);
    if (slug === undefined) return [];
    const base = NAMES.agentsDir;
    const chain = inspectUserChain(p.root, [...chainOf(base, slug), { name: SKILL_FILE, kind: 'file' }]);
    return chain.ok && chain.value[4] !== undefined ? [skillPathOf(base, slug)] : [];
  });
  return [...new Set(found)];
}

/**
 * Hold 2 of a promotion and the whole of a recovery, in one writer transaction that spans the checks, the file
 * create, the syncs and the commit of `promoted`. Before anything is written, the guard rechecks the enabled state,
 * the install generation and the pending purges, and the transaction checks that the item is still the active item
 * at the recorded revision and that the skill that it gives is the recorded one. Any change refuses with nothing
 * published. The recorded folder must still be the recorded folder and hold nothing or the one intended `SKILL.md`.
 * The file is created only in an empty folder, with exclusive no-follow creation. Nothing is renamed, overwritten
 * or deleted, and a doubt is a conflict. After these proofs and before the commit, the same bytes go to the second
 * path, the folder that other agents read; what happens there is only a fact of the report.
 */
function finishPromotion(
  store: Store, p: ProjectRef, itemId: ItemId, env: PromoteEnv, deadline: StoreDeadline, generation: number, ref: ItemRef,
): ShellResult<RecoveryOutcome> {
  const guard: WriteGuard = { generation, noPendingPurge: true };
  return guardedWrite<RecoveryOutcome>(store, { deadline, guard }, (tx, identity) => {
    const confirmed = confirmItemRef(tx, ref, itemId);
    if (!confirmed.ok) return confirmed;
    const intent = readIntent(tx, itemId);
    if (!intent.ok) return intent;
    const row = intent.value;
    if (row === undefined) return ok({ kind: 'none' });
    const path = skillPathOf(NAMES.claudeDir, row.slug);
    const conflict = (reason: ConflictReason): ShellResult<RecoveryOutcome> => ok({ kind: 'conflict', reason, path });
    const examined = examineIntent(tx, p, itemId, row, identity.generation, env);
    if (!examined.ok) return examined;
    if (examined.value.kind === 'done') return ok({ kind: 'none' });
    if (examined.value.kind === 'conflict') return conflict(examined.value.reason);
    const { plan, names } = examined.value;
    if (names.length === 0) {
      const file = join(skillFolder(p.root, NAMES.claudeDir, row.slug), SKILL_FILE);
      const created = createUserFile(file, plan.bytes, FILE_MODE, 'keep', 'sync');
      if (!created.ok) return created.error.code === 'CONCURRENT_CHANGE' ? conflict('foreign') : created;
    }
    const published = checkPublished(p, row, plan);
    if ('conflict' in published) return conflict(published.conflict);
    const synced = syncPublished(p, NAMES.claudeDir, row.slug, published.fileId);
    if (!synced.ok) return synced;
    const rechecked = checkPublished(p, row, plan);
    if ('conflict' in rechecked) return conflict(rechecked.conflict);
    const second = writeSecond(p, row.slug, plan.bytes);
    const moved = userMutationIn(tx, identity, {
      mutation: 'promote', itemId, nowMs: env.now(), generation: identity.generation, expectedRevision: row.itemRevision,
    });
    if (!moved.ok) return moved;
    return ok({ kind: 'promoted', slug: row.slug, path, text: plan.text, second });
  });
}

/**
 * Promote an active item to a skill, on a user command. The skill text, its digest and the secret scan come from
 * `planPromotion`. Hold 1 makes the target folder with an exclusive `mkdir` and records its identity with the
 * intent (an existing target, of any kind, is refused before any intent). Hold 2 creates `SKILL.md` exclusively,
 * syncs, and commits `promoted`. Both holds take the store writer lock, so no forget, retire or uninstall runs
 * inside either of them, and hold 2 rechecks the item revision, the generation, the enabled state and the pending
 * purges again before it writes. An item that already has a recorded promotion resumes it as a recovery. The result
 * carries the full skill text for printing. The call runs no git command that changes the repository.
 */
export function promoteItem(
  p: ProjectRef, itemId: ItemId, env: PromoteEnv, ref: ItemRef = itemId,
): ShellResult<PromotionOutcome> {
  return withStore(p, env, (store, deadline) => {
    const start = readStart(store, deadline, itemId);
    if (!start.ok) return start;
    if (!start.value.hasIntent) {
      const plan = planPromotion(start.value.item, env.archive.scanSecrets, env.sha256 ?? sha256Of);
      if (!plan.ok) return plan;
      const recorded = recordFolder(store, p, start.value, plan.value, env, deadline, ref);
      if (!recorded.ok) return recorded;
    }
    const finished = finishPromotion(store, p, itemId, env, deadline, start.value.generation, ref);
    if (!finished.ok) return finished;
    // No recorded promotion after hold 1 means that a purge or another run finished the item in between.
    return finished.value.kind === 'none' ? curationErr('CURATION_STALE') : ok(finished.value);
  });
}

/**
 * Finish the recorded promotion of an item, or report why it cannot finish. It acts only on the recorded folder
 * identity and on verified intended bytes, under the same writer lock as the promotion. A missing or changed
 * folder, an unrecorded folder, a partial file or a foreign entry is a conflict, even if some bytes match.
 * An item with no recorded promotion, or one that is already promoted, gives `none`.
 */
export function recoverPromotion(
  p: ProjectRef, itemId: ItemId, env: PromoteEnv, ref: ItemRef = itemId,
): ShellResult<RecoveryOutcome> {
  return withStore(p, env, (store, deadline) => {
    const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
    if (!state.ok) return state;
    return finishPromotion(store, p, itemId, env, deadline, state.value.generation, ref);
  });
}

/**
 * Remove the recorded intent of an item whose recorded skill folder is gone, so that the user can promote again.
 * No file is touched. The removal needs a safe path chain that shows the folder as absent: a path that is unsafe,
 * or a folder that exists, in any state, keeps the intent. The intent of a promoted item stays, because the
 * promotion notice of a later purge takes its slug from it. The result tells whether the row was removed.
 */
export function dropAbsentIntent(
  p: ProjectRef, itemId: ItemId, env: PromoteEnv, ref: ItemRef = itemId,
): ShellResult<boolean> {
  return withStore(p, env, (store, deadline) => {
    const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
    if (!state.ok) return state;
    const guard: WriteGuard = { generation: state.value.generation };
    return guardedWrite(store, { deadline, guard }, tx => {
      const confirmed = confirmItemRef(tx, ref, itemId);
      if (!confirmed.ok) return confirmed;
      const intent = readIntent(tx, itemId);
      if (!intent.ok) return intent;
      const item = loadItem(tx, itemId);
      if (!item.ok) return item;
      if (intent.value === undefined || item.value?.state === 'promoted') return ok(false);
      const claude = env.archive.checkClaudeDir(p.root);
      if (!claude.ok) return claude;
      const chain = inspectUserChain(p.root, chainOf(NAMES.claudeDir, intent.value.slug));
      if (!chain.ok || chain.value[3] !== undefined) return ok(false);
      tx.run('DELETE FROM promotion_intents WHERE item_id = ?', itemId);
      return ok(true);
    });
  });
}

/** Doctor reads at most this many unfinished promotions. */
export const MAX_DIAGNOSED_INTENTS = 20;

export interface PromotionSummary {
  /** The recorded promotions of items that are not promoted yet. */
  readonly unfinished: number;
  /** The conflicts among the first `MAX_DIAGNOSED_INTENTS` unfinished promotions, by reason. */
  readonly conflicts: Readonly<Record<ConflictReason, number>>;
}

/**
 * Tell which recorded promotions cannot finish and why, in one read transaction on an open store. It runs the same
 * checks as a recovery, up to the first write, and changes no file and no row. A promoted item has no unfinished
 * promotion, so its intent row, which a later purge needs, is not counted.
 */
export function diagnosePromotions(
  store: Store, p: ProjectRef, env: PromoteEnv, deadline: StoreDeadline,
): ShellResult<PromotionSummary> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const unfinished = `FROM promotion_intents i LEFT JOIN items t ON t.id = i.item_id WHERE t.state IS NOT 'promoted'`;
    const total = int(tx.get(`SELECT count(*) AS n ${unfinished}`) ?? {}, 'n');
    if (total === undefined) return damaged();
    const counts: Record<ConflictReason, number> = { stale: 0, content: 0, missing: 0, identity: 0, foreign: 0 };
    const rows = tx.all(`SELECT i.item_id AS item_id ${unfinished} ORDER BY i.item_id LIMIT ?`, MAX_DIAGNOSED_INTENTS);
    for (const row of rows) {
      const itemId = parseItemId(text(row, 'item_id'));
      if (!itemId.ok) return damaged();
      const intent = readIntent(tx, itemId.value);
      if (!intent.ok) return intent;
      if (intent.value === undefined) continue;
      const examined = examineIntent(tx, p, itemId.value, intent.value, identity.value.generation, env);
      if (!examined.ok) return examined;
      if (examined.value.kind === 'conflict') counts[examined.value.reason] += 1;
    }
    return ok({ unfinished: total, conflicts: Object.freeze(counts) });
  });
}
