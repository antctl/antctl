-- The `outside` origin (ADR-0018 point 1, ADR-0029 point 3, P05 phase 8): a change to your colony
-- that neither a run's action list nor an `antctl` call accounts for. SQLite can't change a CHECK,
-- so history is copied into a new table that allows it; every row, and so every checksum, is
-- unchanged, and the rows written before keep the origin they have.
CREATE TABLE history_new (
  id      TEXT PRIMARY KEY,                         -- UUIDv7
  machine TEXT NOT NULL CHECK (machine <> ''),
  seq     INTEGER NOT NULL CHECK (seq >= 1),        -- 1, 2, 3... per machine
  type    TEXT NOT NULL CHECK (type <> ''),
  at      TEXT NOT NULL,
  actor   TEXT NOT NULL CHECK (actor <> ''),
  origin  TEXT NOT NULL CHECK (origin IN ('you', 'local', 'outside', 'agent', 'core', 'external')),
  project TEXT,
  body    TEXT NOT NULL,                            -- canonical JSON, redacted
  digest  TEXT NOT NULL,
  hash    TEXT NOT NULL,
  UNIQUE (machine, seq)
) STRICT;
INSERT INTO history_new (id, machine, seq, type, at, actor, origin, project, body, digest, hash)
  SELECT id, machine, seq, type, at, actor, origin, project, body, digest, hash FROM history;
DROP TABLE history;
ALTER TABLE history_new RENAME TO history;
CREATE INDEX history_at ON history (at);
CREATE INDEX history_type_at ON history (type, at);
CREATE INDEX history_actor_at ON history (actor, at);
