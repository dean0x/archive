import type { SessionId } from '@internal/contract';

/**
 * The sessions below others, by the `parent` of their side files. A forget goes down only: never to a parent or to a
 * sibling.
 */

/** A forget goes down at most this many levels below a session that it deletes. */
export const MAX_FORGET_DEPTH = 16;

/** The parent of each subagent session. */
export type Parents = ReadonlyMap<SessionId, SessionId>;
/** For each session that started subagents, their ids. */
export type Children = ReadonlyMap<SessionId, readonly SessionId[]>;

export function childrenOf(parents: Parents): Children {
  const children = new Map<SessionId, SessionId[]>();
  for (const [child, parent] of parents) children.set(parent, [...(children.get(parent) ?? []), child]);
  return children;
}

/**
 * The roots, and each session below one of them: level by level, at most `MAX_FORGET_DEPTH` levels down and at most
 * `maxSessions` sessions in all. A circle ends the walk.
 */
export function withBelow(children: Children, roots: readonly SessionId[], maxSessions: number): readonly SessionId[] {
  const taken = new Set(roots);
  let level: readonly SessionId[] = [...taken];
  for (let depth = 0; depth < MAX_FORGET_DEPTH && level.length > 0; depth += 1) {
    const next: SessionId[] = [];
    for (const child of level.flatMap(id => children.get(id) ?? [])) {
      if (taken.size >= maxSessions) break;
      if (taken.has(child)) continue;
      taken.add(child);
      next.push(child);
    }
    level = next;
  }
  return [...taken];
}

/**
 * The ids in the order of a delete: each one after all that are below it. So a forget that stops leaves the way down
 * to each session that is not deleted yet. Sessions at the same height keep their order.
 */
export function deepestFirst(parents: Parents, ids: readonly SessionId[]): readonly SessionId[] {
  const listed = new Set(ids);
  const heights = new Map(ids.map(id => {
    const chain = new Set([id]);
    // The chain grows by one listed session in each turn, so a circle ends it.
    for (let at = parents.get(id); at !== undefined && listed.has(at) && !chain.has(at); at = parents.get(at)) chain.add(at);
    return [id, chain.size] as const;
  }));
  return ids.toSorted((a, b) => (heights.get(b) ?? 0) - (heights.get(a) ?? 0));
}

/** The count of the sessions below one that `counts` takes. */
export function countBelow(children: Children, top: SessionId, counts: (id: SessionId) => boolean): number {
  const seen = new Set([top]);
  // The set holds each session once, and a walk of a set also visits what is added during the walk.
  for (const id of seen) {
    for (const child of children.get(id) ?? []) seen.add(child);
  }
  return [...seen].filter(id => id !== top && counts(id)).length;
}
