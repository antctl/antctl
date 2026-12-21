-- Usage and quota pools (ADR-0030, FR-13.03–FR-13.05, P04 phase 8). History holds the truth: one
-- `run.usage` row per run, and `quota.threshold`, `quota.check` and `quota.reset` rows per pool. These
-- tables are caches of it, written in the same transaction and rebuilt from it at any time.

-- Cache: each run's usage; `amounts` is a JSON object (e.g. `input`, `output`, `cost_usd`), and
-- `effort_used` the level the run used (NULL on a lane without levels), for the scorecard.
CREATE TABLE usage (
  run         TEXT PRIMARY KEY,
  task        TEXT NOT NULL,
  lane        TEXT NOT NULL,
  pool        TEXT NOT NULL,
  goal        TEXT,
  effort_used TEXT,
  unit        TEXT NOT NULL,
  source      TEXT NOT NULL,
  amounts     TEXT NOT NULL,
  at          TEXT NOT NULL,
  history_id  TEXT NOT NULL
) STRICT;
CREATE INDEX usage_pool ON usage (pool, at);

-- Cache: each pool's windows as its agent tool last reported them, with the share used (0 to 1).
CREATE TABLE pool_windows (
  pool       TEXT NOT NULL,
  name       TEXT NOT NULL,
  period     TEXT,
  minutes    REAL,
  used       REAL NOT NULL,
  resets_at  TEXT,
  at         TEXT NOT NULL,
  history_id TEXT NOT NULL,
  PRIMARY KEY (pool, name)
) STRICT;

-- Cache: each pool's quota state: `out` until `until`, after `attempts` failed checks for its reset.
CREATE TABLE pool_states (
  pool       TEXT PRIMARY KEY,
  state      TEXT NOT NULL CHECK (state IN ('out', 'ready')),
  until      TEXT,
  attempts   INTEGER NOT NULL,
  at         TEXT NOT NULL,
  history_id TEXT NOT NULL
) STRICT;

INSERT OR REPLACE INTO usage (run, task, lane, pool, goal, effort_used, unit, source, amounts, at, history_id)
SELECT json_extract(h.body, '$.run'), json_extract(h.body, '$.task'), json_extract(h.body, '$.lane'),
       json_extract(h.body, '$.pool'), json_extract(h.body, '$.goal'),
       COALESCE(json_extract(h.body, '$.effort_used'),
                (SELECT effort_used FROM runs WHERE runs.id = json_extract(h.body, '$.run'))),
       COALESCE(json_extract(h.body, '$.unit'), 'runs'),
       COALESCE(json_extract(h.body, '$.source'), 'estimated'),
       COALESCE(json_extract(h.body, '$.amounts'), '{}'), h.at, h.id
FROM history h
WHERE h.type = 'run.usage' AND json_extract(h.body, '$.run') IS NOT NULL
  AND json_extract(h.body, '$.task') IS NOT NULL AND json_extract(h.body, '$.lane') IS NOT NULL
  AND json_extract(h.body, '$.pool') IS NOT NULL
ORDER BY h.at, h.machine, h.seq;

INSERT OR REPLACE INTO pool_windows (pool, name, period, minutes, used, resets_at, at, history_id)
SELECT json_extract(h.body, '$.pool'), json_extract(w.value, '$.name'),
       json_extract(w.value, '$.period'), json_extract(w.value, '$.minutes'),
       json_extract(w.value, '$.used'), json_extract(w.value, '$.resetsAt'), h.at, h.id
FROM history h
JOIN json_each(h.body, '$.windows') w
WHERE h.type = 'run.usage' AND json_extract(h.body, '$.pool') IS NOT NULL
  AND json_type(w.value, '$.name') = 'text'
  AND json_type(w.value, '$.used') IN ('integer', 'real')
ORDER BY h.at, h.machine, h.seq;
