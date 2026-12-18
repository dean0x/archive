import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { parseSessionId } from '@internal/contract';
import type { Citation, SessionId } from '@internal/contract';
import type { ShellResult } from '../../src/core/errors.js';
import type { RuleItem } from '../../src/core/rules.js';
import { parseItemId } from '../../src/core/schema.js';
import type { ItemId, ItemType } from '../../src/core/schema.js';
import { closeStore, createStore } from '../../src/shell/db.js';
import type { Store } from '../../src/shell/db.js';
import { commitPlan } from '../../src/shell/store.js';
import type { CommitPlan, ItemWrite } from '../../src/shell/store.js';
import type { TestProject } from './env.js';

// A store with synthetic items for the tests of the index file, the loader and the hook handlers.

export const LIMIT = { remainingMs: () => 2_000 };
export const T0 = 1_700_000_000_000;

export type StoreEnv = TestProject & { readonly dbPath: string; readonly store: Store };

export function good<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

export function itemId(slug: string): ItemId {
  return good(parseItemId(`${slug}-abc123def456`));
}

export function sessionId(index: number): SessionId {
  const parsed = parseSessionId(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  if (!parsed.ok) throw new Error('bad session id');
  return parsed.value;
}

const cite = (session: number): Citation => ({ sessionId: sessionId(session), seq: 1 });

/** A new store for a test project. The caller closes it, or lists it for `closeAll`. */
export function openFixtureStore(project: TestProject, opened: Store[]): StoreEnv {
  const store = good(createStore(project.project, { deadline: LIMIT }));
  opened.push(store);
  return { ...project, dbPath: join(project.curationDir, 'curation.db'), store };
}

export function closeAll(opened: Store[]): void {
  for (const store of opened.splice(0)) closeStore(store);
}

export function ruleItem(slug: string, type: ItemType, line: string, over: Partial<RuleItem> = {}): RuleItem {
  return {
    id: itemId(slug), state: 'active',
    fields: { type, title: `Title ${slug}`, line, body: `Body ${slug}`, why: `Why ${slug}` },
    pinned: false, createdAtMs: T0, activeSinceMs: T0, sources: [{ sessionId: sessionId(1), gone: false }], ...over,
  };
}

export function put(slug: string, type: ItemType, line: string, over: Partial<RuleItem> = {}): ItemWrite {
  return { kind: 'put', item: ruleItem(slug, type, line, over), evidence: [cite(1)] };
}

/** Commit items at generation 1. Returns the store revision after the commit. */
export function commitItems(env: StoreEnv, items: readonly ItemWrite[], over: Partial<CommitPlan> = {}): number {
  return good(commitPlan(env.store, { nowMs: T0 + 10, guard: { generation: 1 }, items, ...over }, LIMIT)).revision;
}

export function rawDb<T>(env: Pick<StoreEnv, 'dbPath'>, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(env.dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    return run(db);
  } finally {
    db.close();
  }
}
