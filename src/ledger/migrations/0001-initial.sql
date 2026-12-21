-- The first schema (ADR-0028, P01 phase 4). Times are UTC ISO-8601 text (ADR-0006).

-- Bookkeeping: owner name, machine ID and hostname, schema version, busy-retry count.
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- History: one row per event (ADR-0011), append-only, chained per machine.
CREATE TABLE history (
  id      TEXT PRIMARY KEY,                         -- UUIDv7
  machine TEXT NOT NULL CHECK (machine <> ''),
  seq     INTEGER NOT NULL CHECK (seq >= 1),        -- 1, 2, 3... per machine
  type    TEXT NOT NULL CHECK (type <> ''),
  at      TEXT NOT NULL,
  actor   TEXT NOT NULL CHECK (actor <> ''),
  origin  TEXT NOT NULL CHECK (origin IN ('you', 'local', 'agent', 'core', 'external')),
  project TEXT,
  body    TEXT NOT NULL,                            -- canonical JSON, redacted
  digest  TEXT NOT NULL,
  hash    TEXT NOT NULL,
  UNIQUE (machine, seq)
) STRICT;
CREATE INDEX history_at ON history (at);
CREATE INDEX history_type_at ON history (type, at);
CREATE INDEX history_actor_at ON history (actor, at);

-- History: file contents (and other large content), stored once per hash, redacted.
CREATE TABLE blobs (
  hash      TEXT PRIMARY KEY,                       -- sha256 of content
  content   TEXT NOT NULL,
  size      INTEGER NOT NULL,                       -- bytes, UTF-8
  stored_at TEXT NOT NULL
) STRICT;

-- Bookkeeping: one row per lease held (ADR-0028).
CREATE TABLE leases (
  name              TEXT PRIMARY KEY,
  holder_pid        INTEGER NOT NULL,
  holder_started_at TEXT NOT NULL,
  taken_at          TEXT NOT NULL,
  renewed_at        TEXT NOT NULL
) STRICT;

-- Bookkeeping: how far each reader of history has got (ADR-0011).
CREATE TABLE cursors (
  name       TEXT PRIMARY KEY,
  position   TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- Cache: each file's latest recorded content hash (ADR-0029); NULL hash = deleted.
CREATE TABLE file_latest (
  path       TEXT PRIMARY KEY,
  hash       TEXT,
  history_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
