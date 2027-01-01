// STRICT tables with cheap CHECK limits. Retained history and graveyard copies own their source rows,
// so deleting an item never removes the source links of a copy that still holds its text.
const ID_CHECK = 'length(item_id) BETWEEN 14 AND 77';
const SESSION_CHECK = 'length(session_id) = 36';
const TYPES = `('decision', 'pitfall', 'lesson')`;
const STATES = `('candidate', 'active', 'deprecated', 'retired', 'promoted')`;
const FEEDBACK = `('item_applied', 'item_contradicted')`;
const FIELDS = `
  title TEXT NOT NULL CHECK (length(title) <= 80),
  line TEXT NOT NULL CHECK (length(line) <= 110),
  body TEXT NOT NULL CHECK (length(body) <= 1000),
  why TEXT NOT NULL CHECK (length(why) <= 300)`;
const SOURCE = `
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1))`;

// Each user sequence takes less than a third of its citation size. The pack has at most 40,000 characters.
export const MAX_ATTEMPT_RANGES_JSON = 16_000;

export const SCHEMA_1: readonly string[] = [
  `CREATE TABLE identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  project TEXT NOT NULL CHECK (length(project) = 36),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  debt INTEGER NOT NULL DEFAULT 0 CHECK (debt IN (0, 1))
) STRICT`,
  `CREATE TABLE config (
  key TEXT PRIMARY KEY NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
  value TEXT NOT NULL CHECK (length(value) <= 1024)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE items (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 14 AND 77),
  type TEXT NOT NULL CHECK (type IN ${TYPES}),
  state TEXT NOT NULL CHECK (state IN ${STATES}),${FIELDS},
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  active_since_ms INTEGER CHECK (active_since_ms IS NULL OR active_since_ms >= 0),
  last_used_ms INTEGER CHECK (last_used_ms IS NULL OR last_used_ms >= 0),
  updated_ms INTEGER NOT NULL CHECK (updated_ms >= 0)
) STRICT, WITHOUT ROWID`,
  `CREATE INDEX items_by_state ON items (state, type)`,
  `CREATE TABLE item_sources (
  item_id TEXT NOT NULL REFERENCES items (id) ON DELETE CASCADE,${SOURCE},
  PRIMARY KEY (item_id, session_id, seq)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE history (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  version INTEGER NOT NULL CHECK (version >= 1),
  type TEXT NOT NULL CHECK (type IN ${TYPES}),${FIELDS},
  saved_ms INTEGER NOT NULL CHECK (saved_ms >= 0),
  UNIQUE (item_id, version)
) STRICT`,
  `CREATE TABLE history_sources (
  history_id INTEGER NOT NULL REFERENCES history (id) ON DELETE CASCADE,${SOURCE},
  PRIMARY KEY (history_id, session_id, seq)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE signals (
  item_id TEXT NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  kind TEXT NOT NULL CHECK (kind IN ('applied', 'contradicted')),
  at_ms INTEGER NOT NULL CHECK (at_ms >= 0),
  PRIMARY KEY (item_id, session_id, kind)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE graveyard (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  type TEXT NOT NULL CHECK (type IN ${TYPES}),${FIELDS},
  reason TEXT NOT NULL DEFAULT '' CHECK (length(reason) <= 200),
  removed_ms INTEGER NOT NULL CHECK (removed_ms >= 0)
) STRICT`,
  `CREATE TABLE graveyard_sources (
  graveyard_id INTEGER NOT NULL REFERENCES graveyard (id) ON DELETE CASCADE,${SOURCE},
  PRIMARY KEY (graveyard_id, session_id, seq)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE notices (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  skill_path TEXT NOT NULL,
  source_ids TEXT NOT NULL,
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0)
) STRICT`,
  // An operation row holds identifiers and metadata only: no item text and no citations.
  `CREATE TABLE ops (
  id INTEGER PRIMARY KEY,
  at_ms INTEGER NOT NULL CHECK (at_ms >= 0),
  op TEXT NOT NULL CHECK (length(op) BETWEEN 1 AND 32),
  item_id TEXT CHECK (item_id IS NULL OR ${ID_CHECK}),
  from_state TEXT CHECK (from_state IS NULL OR from_state IN ${STATES}),
  to_state TEXT CHECK (to_state IS NULL OR to_state IN ${STATES}),
  revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT`,
  `CREATE TABLE cursors (
  name TEXT PRIMARY KEY NOT NULL CHECK (length(name) BETWEEN 1 AND 32),
  position INTEGER NOT NULL CHECK (position >= 0)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE session_scan (
  session_id TEXT PRIMARY KEY NOT NULL CHECK (${SESSION_CHECK}),
  scan_seq INTEGER NOT NULL DEFAULT 0 CHECK (scan_seq >= 0),
  deliver_seq INTEGER NOT NULL DEFAULT 0 CHECK (deliver_seq >= 0),
  user_events INTEGER NOT NULL DEFAULT 0 CHECK (user_events >= 0),
  updated_ms INTEGER NOT NULL DEFAULT 0 CHECK (updated_ms >= 0)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE header_scan (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  upper INTEGER CHECK (upper IS NULL OR upper >= 0)
) STRICT`,
  `CREATE TABLE budgets (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  spawn_stamp_ms INTEGER NOT NULL DEFAULT 0 CHECK (spawn_stamp_ms >= 0),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  failure_key TEXT CHECK (failure_key IS NULL OR length(failure_key) <= 128),
  backoff_until_ms INTEGER NOT NULL DEFAULT 0 CHECK (backoff_until_ms >= 0),
  maintenance_ms INTEGER CHECK (maintenance_ms IS NULL OR maintenance_ms >= 0),
  last_review_ms INTEGER CHECK (last_review_ms IS NULL OR last_review_ms >= 0),
  review_due INTEGER NOT NULL DEFAULT 0 CHECK (review_due IN (0, 1))
) STRICT`,
  `CREATE TABLE slots (
  id INTEGER PRIMARY KEY,
  reserved_ms INTEGER NOT NULL CHECK (reserved_ms >= 0),
  token TEXT NOT NULL CHECK (length(token) BETWEEN 16 AND 64),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'used', 'freed'))
) STRICT`,
  `CREATE INDEX slots_by_time ON slots (reserved_ms)`,
  `CREATE TABLE parked_batches (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  from_seq INTEGER NOT NULL CHECK (from_seq >= 0),
  to_seq INTEGER NOT NULL CHECK (to_seq >= from_seq),
  code TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 40),
  parked_ms INTEGER NOT NULL CHECK (parked_ms >= 0)
) STRICT`,
  `CREATE TABLE claims (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL CHECK (length(token) BETWEEN 16 AND 64),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  pid INTEGER NOT NULL CHECK (pid > 0),
  claimed_ms INTEGER NOT NULL CHECK (claimed_ms >= 0),
  heartbeat_ms INTEGER NOT NULL CHECK (heartbeat_ms >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT`,
  `CREATE TABLE pending_purges (
  token TEXT NOT NULL CHECK (length(token) BETWEEN 16 AND 64),
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  confirmed INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1)),
  PRIMARY KEY (token, session_id)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE signal_keys (
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  kind TEXT NOT NULL CHECK (kind IN ${FEEDBACK}),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  PRIMARY KEY (item_id, session_id, kind)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE outbox (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ${FEEDBACK}),
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  citation TEXT CHECK (citation IS NULL OR length(citation) <= 64),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
) STRICT`,
  // One row for each checkout whose devflow config the switch changed or is about to change. The row holds the
  // device and inode of the checkout folder and of its .devflow folder. The config pair is the file that the next
  // step expects: the prior file while the state is intent, the file that the switch wrote once it is applied.
  // A finished restore deletes the row.
  `CREATE TABLE devflow_undo (
  root TEXT PRIMARY KEY NOT NULL CHECK (length(root) BETWEEN 1 AND 4096),
  state TEXT NOT NULL CHECK (state IN ('intent', 'applied')),
  root_dev TEXT NOT NULL,
  root_ino TEXT NOT NULL,
  dir_dev TEXT NOT NULL,
  dir_ino TEXT NOT NULL,
  config_dev TEXT,
  config_ino TEXT,
  config_created INTEGER NOT NULL DEFAULT 0 CHECK (config_created IN (0, 1)),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE promotion_intents (
  item_id TEXT PRIMARY KEY NOT NULL CHECK (${ID_CHECK}),
  slug TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 63),
  folder_dev TEXT NOT NULL,
  folder_ino TEXT NOT NULL,
  item_revision INTEGER NOT NULL CHECK (item_revision >= 1),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  content_sha TEXT NOT NULL CHECK (length(content_sha) = 64),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0)
) STRICT, WITHOUT ROWID`,
];

const REPLACES = 'replaces TEXT CHECK (replaces IS NULL OR length(replaces) BETWEEN 14 AND 77)';
const add = (sql: string, columns: string): string => sql.replace('\n) STRICT', `,\n${columns}\n) STRICT`);

export const SCHEMA_2: readonly string[] = [
  ...SCHEMA_1.map(sql => {
    const types = sql.replace(`IN ${TYPES}`, `IN ('decision', 'pitfall', 'lesson', 'wish')`);
    // The identity check of every writer needs the revision column for its format.
    if (sql.startsWith('CREATE TABLE identity (')) return sql.replaceAll('revision', 'store_revision');
    if (sql.startsWith('CREATE TABLE items (')) return add(types,
      `  look TEXT NOT NULL DEFAULT 'none' CHECK (look IN ('none', 'ready', 'wait', 'kept')),
  ${REPLACES},
  review_member INTEGER NOT NULL DEFAULT 0 CHECK (review_member IN (0, 1, 2))`);
    if (sql.startsWith('CREATE TABLE graveyard (')) return add(types, `  ${REPLACES}`);
    if (sql.startsWith('CREATE TABLE session_scan (')) return add(sql,
      `  chars INTEGER NOT NULL DEFAULT 0 CHECK (chars >= 0),
  oldest_ms INTEGER CHECK (oldest_ms IS NULL OR oldest_ms >= 0)`);
    if (sql.startsWith('CREATE TABLE budgets (')) return add(sql,
      `  side_runs INTEGER NOT NULL DEFAULT 0 CHECK (side_runs >= 0),
  review_clock_ms INTEGER CHECK (review_clock_ms IS NULL OR review_clock_ms >= 0),
  review_new INTEGER NOT NULL DEFAULT 0 CHECK (review_new >= 0)`);
    return types;
  }),
  `CREATE TABLE attempts (
  mode TEXT NOT NULL CHECK (mode IN ('extract', 'check', 'review')),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 128),
  count INTEGER NOT NULL CHECK (count >= 1),
  updated_ms INTEGER NOT NULL CHECK (updated_ms >= 0),
  ranges TEXT CHECK (ranges IS NULL OR (length(ranges) <= ${MAX_ATTEMPT_RANGES_JSON} AND json_valid(ranges))),
  CHECK ((mode = 'extract') = (ranges IS NOT NULL)),
  PRIMARY KEY (mode, key)
) STRICT, WITHOUT ROWID`,
];
