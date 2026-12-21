-- Tasks, runs and run tokens (ADR-0022, ADR-0023, P04 phases 1 and 2). History holds the truth:
-- `task.created`, `run.started`, `run.session`, `run.ended`, `transition` and `token.*` rows. These
-- tables are caches of it, written in the same transaction and rebuilt from it at any time.

-- Cache: each task's current state.
CREATE TABLE tasks (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  lane       TEXT,
  title      TEXT NOT NULL,
  assigner   TEXT NOT NULL,
  state      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  history_id TEXT NOT NULL
) STRICT;
CREATE INDEX tasks_state ON tasks (state);

-- Cache: each run's current state; `end_reason` is set once it ended.
CREATE TABLE runs (
  id         TEXT PRIMARY KEY,
  task       TEXT NOT NULL,
  lane       TEXT NOT NULL,
  kind       TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('running', 'ended')),
  end_reason TEXT,
  session    TEXT,
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  history_id TEXT NOT NULL
) STRICT;
CREATE INDEX runs_task ON runs (task);

-- Cache: run tokens by the hash of their value (the value itself is never stored); a revoked one
-- has `revoked_at`.
CREATE TABLE run_tokens (
  hash       TEXT PRIMARY KEY,
  run        TEXT NOT NULL,
  task       TEXT NOT NULL,
  turn       INTEGER NOT NULL,
  issued_at  TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE INDEX run_tokens_run ON run_tokens (run);

-- An out-of-quota lane's expected reset time (ADR-0030 point 5), from its `lane.state` row.
ALTER TABLE lane_states ADD COLUMN until TEXT;
UPDATE lane_states SET until = (SELECT json_extract(body, '$.until') FROM history WHERE history.id = lane_states.history_id);
