import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { planPromotion } from '../core/promote.js';
import type { ConflictReason, Sha256, SkillPlan } from '../core/promote.js';
import { skillPathOf } from '../core/purge.js';
import type { ItemId } from '../core/schema.js';
import { withTx } from './db.js';
import type { ReadTx, Store, StoreDeadline } from './db.js';
import {
  createUserDirectory, createUserFile, inspectUserChain, listUserDirectory, readUserFile, syncDirectory, syncUserFile,
} from './fsguard.js';
import type { ChainPart, FileIdentity } from './fsguard.js';
import type { ArchivePort } from './ports.js';
import { withStore } from './purge.js';
import type { PurgeEnv } from './purge-tx.js';
import { damaged, int, text } from './rows.js';
import { guardedWrite, hasPendingPurge, loadItems, readIdentity, userMutationIn } from './store.js';
import type { StoredItem, WriteGuard } from './store.js';

const SKILL_FILE = 'SKILL.md';
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;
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

function chainOf(slug: string): readonly ChainPart[] {
  return [
    { name: NAMES.claudeDir, kind: 'directory' }, { name: NAMES.claudeSkillsDir, kind: 'directory' },
    { name: slug, kind: 'directory' },
  ];
}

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
  if (slug === undefined || !SLUG.test(slug) || folderDev === undefined || folderIno === undefined ||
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
 * Hold 1 of a promotion, in one short writer transaction. The guard rechecks the identity, the enabled state, the
 * install generation and the pending purges, and the item must still be the active item at the revision that was
 * planned. The paths pass `checkClaudeDir` and the chain guard, and the target must be absent. Missing parents
 * and the target are made with plain `mkdir`, so a path that exists is refused. The folder identity, the digest
 * and the item revision are recorded before the transaction commits.
 */
function recordFolder(
  store: Store, p: ProjectRef, start: Start, plan: SkillPlan, env: PromoteEnv, deadline: StoreDeadline,
): ShellResult<void> {
  const guard: WriteGuard = { generation: start.generation, noPendingPurge: true };
  return guardedWrite(store, { deadline, guard }, (tx, identity) => {
    const item = loadItem(tx, start.item.id);
    if (!item.ok) return item;
    if (item.value === undefined) return err('NOT_FOUND');
    if (item.value.state !== 'active' || item.value.revision !== start.item.revision) return curationErr('CURATION_STALE');
    const known = readIntent(tx, start.item.id);
    if (!known.ok) return known;
    if (known.value !== undefined) return err('CONCURRENT_CHANGE');
    const claude = env.archive.checkClaudeDir(p.root);
    if (!claude.ok) return claude;
    const chain = inspectUserChain(p.root, chainOf(plan.slug));
    if (!chain.ok) return chain;
    const [, claudeDir, skillsDir, target] = chain.value;
    if (target !== undefined) return err('CONCURRENT_CHANGE');
    const parents = [
      ...(claudeDir === undefined ? [join(p.root, NAMES.claudeDir)] : []),
      ...(skillsDir === undefined ? [join(p.root, NAMES.claudeDir, NAMES.claudeSkillsDir)] : []),
    ];
    for (const parent of parents) {
      const made = createUserDirectory(parent, FOLDER_MODE);
      if (!made.ok) return made;
    }
    const folder = createUserDirectory(join(p.root, NAMES.claudeDir, NAMES.claudeSkillsDir, plan.slug), FOLDER_MODE);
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
  const chain = inspectUserChain(p.root, chainOf(row.slug));
  if (!chain.ok) return { conflict: 'identity' };
  const folder = chain.value[3];
  if (folder === undefined) return { conflict: 'missing' };
  if (folder.dev.toString() !== row.folderDev || folder.ino.toString() !== row.folderIno) return { conflict: 'identity' };
  const names = listUserDirectory(join(p.root, NAMES.claudeDir, NAMES.claudeSkillsDir, row.slug), folder, MAX_FOLDER_ENTRIES);
  if (!names.ok || names.value.length !== 1 || names.value[0] !== SKILL_FILE) return { conflict: 'foreign' };
  const read = readUserFile(join(p.root, NAMES.claudeDir, NAMES.claudeSkillsDir, row.slug, SKILL_FILE), plan.bytes.length);
  if (!read.ok || !read.value.bytes.equals(plan.bytes)) return { conflict: 'foreign' };
  return { fileId: read.value.stat };
}

function syncPublished(p: ProjectRef, slug: string, fileId: FileIdentity): ShellResult<void> {
  const skills = join(p.root, NAMES.claudeDir, NAMES.claudeSkillsDir);
  const synced = syncUserFile(join(skills, slug, SKILL_FILE), fileId);
  if (!synced.ok) return synced;
  // The file, then the folder that names it, then each parent that names a folder that this call may have made.
  for (const folder of [join(skills, slug), skills, join(p.root, NAMES.claudeDir), p.root]) {
    const done = syncDirectory(folder);
    if (!done.ok) return done;
  }
  return ok(undefined);
}

/**
 * Hold 2 of a promotion and the whole of a recovery, in one writer transaction that spans the checks, the file
 * create, the syncs and the commit of `promoted`. Before anything is written, the guard rechecks the enabled state,
 * the install generation and the pending purges, and the transaction checks that the item is still the active item
 * at the recorded revision and that the skill that it gives is the recorded one. Any change refuses with nothing
 * published. The recorded folder must still be the recorded folder and hold nothing or the one intended `SKILL.md`.
 * The file is created only in an empty folder, with exclusive no-follow creation. Nothing is renamed, overwritten
 * or deleted, and a doubt is a conflict.
 */
function finishPromotion(
  store: Store, p: ProjectRef, itemId: ItemId, env: PromoteEnv, deadline: StoreDeadline, generation: number,
): ShellResult<RecoveryOutcome> {
  const guard: WriteGuard = { generation, noPendingPurge: true };
  return guardedWrite<RecoveryOutcome>(store, { deadline, guard }, (tx, identity) => {
    const intent = readIntent(tx, itemId);
    if (!intent.ok) return intent;
    const row = intent.value;
    if (row === undefined) return ok({ kind: 'none' });
    const path = skillPathOf(row.slug);
    const conflict = (reason: ConflictReason): ShellResult<RecoveryOutcome> => ok({ kind: 'conflict', reason, path });
    const item = loadItem(tx, itemId);
    if (!item.ok) return item;
    if (item.value === undefined) return conflict('stale');
    if (item.value.state === 'promoted') return ok({ kind: 'none' });
    if (item.value.state !== 'active' || item.value.revision !== row.itemRevision || row.generation !== identity.generation) {
      return conflict('stale');
    }
    const plan = planPromotion(item.value, env.archive.scanSecrets, env.sha256 ?? sha256Of);
    if (!plan.ok) return plan;
    if (plan.value.slug !== row.slug || plan.value.sha256 !== row.contentSha) return conflict('content');
    const claude = env.archive.checkClaudeDir(p.root);
    if (!claude.ok) return claude;
    const chain = inspectUserChain(p.root, chainOf(row.slug));
    if (!chain.ok) return conflict('identity');
    const folder = chain.value[3];
    if (folder === undefined) return conflict('missing');
    if (folder.dev.toString() !== row.folderDev || folder.ino.toString() !== row.folderIno) return conflict('identity');
    const names = listUserDirectory(join(p.root, NAMES.claudeDir, NAMES.claudeSkillsDir, row.slug), folder, MAX_FOLDER_ENTRIES);
    if (!names.ok) return conflict('foreign');
    if (names.value.length === 0) {
      const created = createUserFile(
        join(p.root, NAMES.claudeDir, NAMES.claudeSkillsDir, row.slug, SKILL_FILE), plan.value.bytes, FILE_MODE, 'keep',
      );
      if (!created.ok) return created.error.code === 'CONCURRENT_CHANGE' ? conflict('foreign') : created;
    }
    const published = checkPublished(p, row, plan.value);
    if ('conflict' in published) return conflict(published.conflict);
    const synced = syncPublished(p, row.slug, published.fileId);
    if (!synced.ok) return synced;
    const rechecked = checkPublished(p, row, plan.value);
    if ('conflict' in rechecked) return conflict(rechecked.conflict);
    const moved = userMutationIn(tx, identity, {
      mutation: 'promote', itemId, nowMs: env.now(), generation: identity.generation, expectedRevision: row.itemRevision,
    });
    if (!moved.ok) return moved;
    return ok({ kind: 'promoted', slug: row.slug, path, text: plan.value.text });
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
export function promoteItem(p: ProjectRef, itemId: ItemId, env: PromoteEnv): ShellResult<PromotionOutcome> {
  return withStore(p, env, (store, deadline) => {
    const start = readStart(store, deadline, itemId);
    if (!start.ok) return start;
    if (!start.value.hasIntent) {
      const plan = planPromotion(start.value.item, env.archive.scanSecrets, env.sha256 ?? sha256Of);
      if (!plan.ok) return plan;
      const recorded = recordFolder(store, p, start.value, plan.value, env, deadline);
      if (!recorded.ok) return recorded;
    }
    const finished = finishPromotion(store, p, itemId, env, deadline, start.value.generation);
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
export function recoverPromotion(p: ProjectRef, itemId: ItemId, env: PromoteEnv): ShellResult<RecoveryOutcome> {
  return withStore(p, env, (store, deadline) => {
    const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
    if (!state.ok) return state;
    return finishPromotion(store, p, itemId, env, deadline, state.value.generation);
  });
}

/**
 * Remove the recorded intent of an item whose recorded skill folder is gone, so that the user can promote again.
 * No file is touched. The removal needs a safe path chain that shows the folder as absent: a path that is unsafe,
 * or a folder that exists, in any state, keeps the intent. The intent of a promoted item stays, because the
 * promotion notice of a later purge takes its slug from it. The result tells whether the row was removed.
 */
export function dropAbsentIntent(p: ProjectRef, itemId: ItemId, env: PromoteEnv): ShellResult<boolean> {
  return withStore(p, env, (store, deadline) => {
    const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
    if (!state.ok) return state;
    const guard: WriteGuard = { generation: state.value.generation };
    return guardedWrite(store, { deadline, guard }, tx => {
      const intent = readIntent(tx, itemId);
      if (!intent.ok) return intent;
      const item = loadItem(tx, itemId);
      if (!item.ok) return item;
      if (intent.value === undefined || item.value?.state === 'promoted') return ok(false);
      const claude = env.archive.checkClaudeDir(p.root);
      if (!claude.ok) return claude;
      const chain = inspectUserChain(p.root, chainOf(intent.value.slug));
      if (!chain.ok || chain.value[3] !== undefined) return ok(false);
      tx.run('DELETE FROM promotion_intents WHERE item_id = ?', itemId);
      return ok(true);
    });
  });
}
