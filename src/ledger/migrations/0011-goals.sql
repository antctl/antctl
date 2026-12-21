-- Goals and the tasks of a goal (ADR-0022, FR-09.01–FR-09.12, P06 phase 1). History holds the
-- truth: `goal.created`, `goal.priority`, `goal.planner` and a goal's `transition` rows, and
-- `task.created` with its goal, owner, assigner, chain and waits, `task.moved` and `task.waits`.
-- These tables are caches of it. A goal's `closed` is `done` or `cancelled` once stored; its other
-- states are worked out from its tasks on read. A task's `kind` is a free label that a task may
-- leave out, so `tasks` is copied into a table where it may be empty (SQLite can't loosen a column).

DROP TABLE IF EXISTS goals;
CREATE TABLE goals (
  id         TEXT PRIMARY KEY,
  text       TEXT NOT NULL,
  project    TEXT,
  priority   TEXT NOT NULL,
  planner    TEXT NOT NULL,
  creator    TEXT NOT NULL,
  closed     TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  history_id TEXT NOT NULL
) STRICT;

-- `owner` is `person:<name>`, `process:<name>` or `bare:<lane>`; `chain`, `waits_for` are JSON
-- lists of agents and task ids; `blocked_on` is what a `blocked` task waits for, as JSON.
CREATE TABLE tasks_new (
  id            TEXT PRIMARY KEY,
  kind          TEXT,
  lane          TEXT,
  title         TEXT NOT NULL,
  assigner      TEXT NOT NULL,
  state         TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  history_id    TEXT NOT NULL,
  goal          TEXT,
  project       TEXT,
  owner         TEXT,
  parent        TEXT,
  chain         TEXT NOT NULL DEFAULT '[]',
  effort        TEXT,
  waits_for     TEXT NOT NULL DEFAULT '[]',
  quiet_minutes REAL,
  plan_key      TEXT,
  blocked_on    TEXT
) STRICT;
INSERT INTO tasks_new (id, kind, lane, title, assigner, state, created_at, updated_at, history_id)
  SELECT id, kind, lane, title, assigner, state, created_at, updated_at, history_id FROM tasks;
DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;
CREATE INDEX tasks_state ON tasks (state);
CREATE INDEX tasks_goal ON tasks (goal);
