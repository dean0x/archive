-- Seeded with createStore, commitPlan and applyUserMutation at 8a628d7 (0.3.1); exported with sqlite3 .dump.
PRAGMA journal_mode = DELETE;
PRAGMA synchronous = FULL;
PRAGMA secure_delete = ON;
PRAGMA temp_store = MEMORY;
PRAGMA trusted_schema = OFF;
PRAGMA application_id = 1296258386;
PRAGMA user_version = 1;
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  project TEXT NOT NULL CHECK (length(project) = 36),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  debt INTEGER NOT NULL DEFAULT 0 CHECK (debt IN (0, 1))
) STRICT;
INSERT INTO identity VALUES(1,'12345678-1234-4234-8234-123456789abc',1,1,3,0);
CREATE TABLE config (
  key TEXT PRIMARY KEY NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
  value TEXT NOT NULL CHECK (length(value) <= 1024)
) STRICT, WITHOUT ROWID;
CREATE TABLE items (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 14 AND 77),
  type TEXT NOT NULL CHECK (type IN ('decision', 'pitfall', 'lesson')),
  state TEXT NOT NULL CHECK (state IN ('candidate', 'active', 'deprecated', 'retired', 'promoted')),
  title TEXT NOT NULL CHECK (length(title) <= 80),
  line TEXT NOT NULL CHECK (length(line) <= 110),
  body TEXT NOT NULL CHECK (length(body) <= 1000),
  why TEXT NOT NULL CHECK (length(why) <= 300),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  active_since_ms INTEGER CHECK (active_since_ms IS NULL OR active_since_ms >= 0),
  last_used_ms INTEGER CHECK (last_used_ms IS NULL OR last_used_ms >= 0),
  updated_ms INTEGER NOT NULL CHECK (updated_ms >= 0)
) STRICT, WITHOUT ROWID;
INSERT INTO items VALUES('bucket-abc123def456','lesson','candidate','Title bucket','Set the bucket on a level board.','Body bucket','Why bucket',0,1,1700000000000,NULL,NULL,1700000000010);
INSERT INTO items VALUES('compass-abc123def456','lesson','active','Title compass','Check the compass.','Body compass','Why compass',1,2,1700000000000,1700000000000,NULL,1700000000020);
INSERT INTO items VALUES('lantern-abc123def456','lesson','active','Title lantern','Carry a paper trail map.','Body lantern','Why lantern',0,2,1700000000000,1700000000000,1700000000030,1700000000030);
INSERT INTO items VALUES('rope-abc123def456','lesson','promoted','Title rope','Keep the rope dry.','Body rope','Why rope',0,1,1700000000000,NULL,NULL,1700000000010);
INSERT INTO items VALUES('switch-abc123def456','lesson','deprecated','Title switch','Check the spare switch.','Body switch','Why switch',0,1,1700000000000,NULL,NULL,1700000000010);
INSERT INTO items VALUES('whistle-abc123def456','lesson','retired','Title whistle','Carry a spare whistle.','Body whistle','Why whistle',0,1,1700000000000,NULL,NULL,1700000000010);
CREATE TABLE item_sources (
  item_id TEXT NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (length(session_id) = 36),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1)),
  PRIMARY KEY (item_id, session_id, seq)
) STRICT, WITHOUT ROWID;
INSERT INTO item_sources VALUES('bucket-abc123def456','00000000-0000-4000-8000-000000000001',3,0);
INSERT INTO item_sources VALUES('bucket-abc123def456','00000000-0000-4000-8000-000000000002',5,1);
INSERT INTO item_sources VALUES('compass-abc123def456','00000000-0000-4000-8000-000000000001',3,0);
INSERT INTO item_sources VALUES('compass-abc123def456','00000000-0000-4000-8000-000000000002',5,1);
INSERT INTO item_sources VALUES('lantern-abc123def456','00000000-0000-4000-8000-000000000001',3,0);
INSERT INTO item_sources VALUES('lantern-abc123def456','00000000-0000-4000-8000-000000000002',5,1);
INSERT INTO item_sources VALUES('rope-abc123def456','00000000-0000-4000-8000-000000000001',3,0);
INSERT INTO item_sources VALUES('rope-abc123def456','00000000-0000-4000-8000-000000000002',5,1);
INSERT INTO item_sources VALUES('switch-abc123def456','00000000-0000-4000-8000-000000000001',3,0);
INSERT INTO item_sources VALUES('switch-abc123def456','00000000-0000-4000-8000-000000000002',5,1);
INSERT INTO item_sources VALUES('whistle-abc123def456','00000000-0000-4000-8000-000000000001',3,0);
INSERT INTO item_sources VALUES('whistle-abc123def456','00000000-0000-4000-8000-000000000002',5,1);
CREATE TABLE history (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 14 AND 77),
  version INTEGER NOT NULL CHECK (version >= 1),
  type TEXT NOT NULL CHECK (type IN ('decision', 'pitfall', 'lesson')),
  title TEXT NOT NULL CHECK (length(title) <= 80),
  line TEXT NOT NULL CHECK (length(line) <= 110),
  body TEXT NOT NULL CHECK (length(body) <= 1000),
  why TEXT NOT NULL CHECK (length(why) <= 300),
  saved_ms INTEGER NOT NULL CHECK (saved_ms >= 0),
  UNIQUE (item_id, version)
) STRICT;
INSERT INTO history VALUES(1,'lantern-abc123def456',1,'lesson','Title lantern','Carry a paper map.','Body lantern','Why lantern',1700000000030);
CREATE TABLE history_sources (
  history_id INTEGER NOT NULL REFERENCES history (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (length(session_id) = 36),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1)),
  PRIMARY KEY (history_id, session_id, seq)
) STRICT, WITHOUT ROWID;
INSERT INTO history_sources VALUES(1,'00000000-0000-4000-8000-000000000001',3,0);
INSERT INTO history_sources VALUES(1,'00000000-0000-4000-8000-000000000002',5,1);
CREATE TABLE signals (
  item_id TEXT NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (length(session_id) = 36),
  kind TEXT NOT NULL CHECK (kind IN ('applied', 'contradicted')),
  at_ms INTEGER NOT NULL CHECK (at_ms >= 0),
  PRIMARY KEY (item_id, session_id, kind)
) STRICT, WITHOUT ROWID;
INSERT INTO signals VALUES('lantern-abc123def456','00000000-0000-4000-8000-000000000001','applied',1700000000030);
CREATE TABLE graveyard (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 14 AND 77),
  type TEXT NOT NULL CHECK (type IN ('decision', 'pitfall', 'lesson')),
  title TEXT NOT NULL CHECK (length(title) <= 80),
  line TEXT NOT NULL CHECK (length(line) <= 110),
  body TEXT NOT NULL CHECK (length(body) <= 1000),
  why TEXT NOT NULL CHECK (length(why) <= 300),
  reason TEXT NOT NULL DEFAULT '' CHECK (length(reason) <= 200),
  removed_ms INTEGER NOT NULL CHECK (removed_ms >= 0)
) STRICT;
INSERT INTO graveyard VALUES(1,'ladder-abc123def456','lesson','Title ladder','Use the short ladder.','Body ladder','Why ladder','expired',1700000000030);
CREATE TABLE graveyard_sources (
  graveyard_id INTEGER NOT NULL REFERENCES graveyard (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (length(session_id) = 36),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1)),
  PRIMARY KEY (graveyard_id, session_id, seq)
) STRICT, WITHOUT ROWID;
INSERT INTO graveyard_sources VALUES(1,'00000000-0000-4000-8000-000000000001',3,0);
INSERT INTO graveyard_sources VALUES(1,'00000000-0000-4000-8000-000000000002',5,1);
CREATE TABLE notices (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 14 AND 77),
  skill_path TEXT NOT NULL,
  source_ids TEXT NOT NULL,
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0)
) STRICT;
CREATE TABLE ops (
  id INTEGER PRIMARY KEY,
  at_ms INTEGER NOT NULL CHECK (at_ms >= 0),
  op TEXT NOT NULL CHECK (length(op) BETWEEN 1 AND 32),
  item_id TEXT CHECK (item_id IS NULL OR length(item_id) BETWEEN 14 AND 77),
  from_state TEXT CHECK (from_state IS NULL OR from_state IN ('candidate', 'active', 'deprecated', 'retired', 'promoted')),
  to_state TEXT CHECK (to_state IS NULL OR to_state IN ('candidate', 'active', 'deprecated', 'retired', 'promoted')),
  revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT;
INSERT INTO ops VALUES(1,1700000000020,'pin','compass-abc123def456','active','active',2);
INSERT INTO ops VALUES(2,1700000000030,'curate','lantern-abc123def456',NULL,NULL,3);
CREATE TABLE cursors (
  name TEXT PRIMARY KEY NOT NULL CHECK (length(name) BETWEEN 1 AND 32),
  position INTEGER NOT NULL CHECK (position >= 0)
) STRICT, WITHOUT ROWID;
INSERT INTO cursors VALUES('published',9);
CREATE TABLE session_scan (
  session_id TEXT PRIMARY KEY NOT NULL CHECK (length(session_id) = 36),
  scan_seq INTEGER NOT NULL DEFAULT 0 CHECK (scan_seq >= 0),
  deliver_seq INTEGER NOT NULL DEFAULT 0 CHECK (deliver_seq >= 0),
  user_events INTEGER NOT NULL DEFAULT 0 CHECK (user_events >= 0),
  updated_ms INTEGER NOT NULL DEFAULT 0 CHECK (updated_ms >= 0)
) STRICT, WITHOUT ROWID;
INSERT INTO session_scan VALUES('00000000-0000-4000-8000-000000000001',8,3,2,1700000000030);
CREATE TABLE header_scan (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  upper INTEGER CHECK (upper IS NULL OR upper >= 0)
) STRICT;
INSERT INTO header_scan VALUES(1,3,4);
CREATE TABLE budgets (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  spawn_stamp_ms INTEGER NOT NULL DEFAULT 0 CHECK (spawn_stamp_ms >= 0),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  failure_key TEXT CHECK (failure_key IS NULL OR length(failure_key) <= 128),
  backoff_until_ms INTEGER NOT NULL DEFAULT 0 CHECK (backoff_until_ms >= 0),
  maintenance_ms INTEGER CHECK (maintenance_ms IS NULL OR maintenance_ms >= 0),
  last_review_ms INTEGER CHECK (last_review_ms IS NULL OR last_review_ms >= 0),
  review_due INTEGER NOT NULL DEFAULT 0 CHECK (review_due IN (0, 1))
) STRICT;
INSERT INTO budgets VALUES(1,0,1,'range-a',1700000000100,1700000000020,1700000000005,1);
CREATE TABLE slots (
  id INTEGER PRIMARY KEY,
  reserved_ms INTEGER NOT NULL CHECK (reserved_ms >= 0),
  token TEXT NOT NULL CHECK (length(token) BETWEEN 16 AND 64),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'used', 'freed'))
) STRICT;
CREATE TABLE parked_batches (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL CHECK (length(session_id) = 36),
  from_seq INTEGER NOT NULL CHECK (from_seq >= 0),
  to_seq INTEGER NOT NULL CHECK (to_seq >= from_seq),
  code TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 40),
  parked_ms INTEGER NOT NULL CHECK (parked_ms >= 0)
) STRICT;
INSERT INTO parked_batches VALUES(1,'00000000-0000-4000-8000-000000000001',6,8,'BAD_BATCH',1700000000030);
CREATE TABLE claims (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL CHECK (length(token) BETWEEN 16 AND 64),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  pid INTEGER NOT NULL CHECK (pid > 0),
  claimed_ms INTEGER NOT NULL CHECK (claimed_ms >= 0),
  heartbeat_ms INTEGER NOT NULL CHECK (heartbeat_ms >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT;
CREATE TABLE pending_purges (
  token TEXT NOT NULL CHECK (length(token) BETWEEN 16 AND 64),
  session_id TEXT NOT NULL CHECK (length(session_id) = 36),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  confirmed INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1)),
  PRIMARY KEY (token, session_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE signal_keys (
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 14 AND 77),
  session_id TEXT NOT NULL CHECK (length(session_id) = 36),
  kind TEXT NOT NULL CHECK (kind IN ('item_applied', 'item_contradicted')),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  PRIMARY KEY (item_id, session_id, kind)
) STRICT, WITHOUT ROWID;
INSERT INTO signal_keys VALUES('lantern-abc123def456','00000000-0000-4000-8000-000000000001','item_applied',1700000000030);
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('item_applied', 'item_contradicted')),
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 14 AND 77),
  session_id TEXT NOT NULL CHECK (length(session_id) = 36),
  citation TEXT CHECK (citation IS NULL OR length(citation) <= 64),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
) STRICT;
INSERT INTO outbox VALUES(1,'item_applied','lantern-abc123def456','00000000-0000-4000-8000-000000000001',NULL,'Used the map.',1700000000030,0);
CREATE TABLE devflow_undo (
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
) STRICT, WITHOUT ROWID;
CREATE TABLE promotion_intents (
  item_id TEXT PRIMARY KEY NOT NULL CHECK (length(item_id) BETWEEN 14 AND 77),
  slug TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 63),
  folder_dev TEXT NOT NULL,
  folder_ino TEXT NOT NULL,
  item_revision INTEGER NOT NULL CHECK (item_revision >= 1),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  content_sha TEXT NOT NULL CHECK (length(content_sha) = 64),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0)
) STRICT, WITHOUT ROWID;
CREATE INDEX items_by_state ON items (state, type);
CREATE INDEX slots_by_time ON slots (reserved_ms);
COMMIT;
PRAGMA foreign_keys = ON;
