-- Runs name their agent, and the agent and project registry (ADR-0023 point 6, FR-09.24, FR-14.06,
-- FR-14.12, P05 phase 1). A `wake` or `desk` run has no task, so `task` may be empty on runs, run
-- tokens and usage; each run records its agent (`person:<name>`, `process:<name>`, `bare`, or none)
-- and the pipe serving it, from its `run.started` row. SQLite can't loosen a column, so those three
-- tables are copied into new ones. History holds the truth; every table here is a cache of it.

CREATE TABLE runs_new (
  id                TEXT PRIMARY KEY,
  task              TEXT,
  lane              TEXT NOT NULL,
  kind              TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('running', 'ended')),
  end_reason        TEXT,
  session           TEXT,
  started_at        TEXT NOT NULL,
  ended_at          TEXT,
  history_id        TEXT NOT NULL,
  effort            TEXT,
  effort_used       TEXT,
  holder_pid        INTEGER,
  holder_started_at TEXT,
  pid               INTEGER,
  pid_started_at    TEXT,
  agent             TEXT,
  pipe              TEXT
) STRICT;
INSERT INTO runs_new (id, task, lane, kind, state, end_reason, session, started_at, ended_at,
  history_id, effort, effort_used, holder_pid, holder_started_at, pid, pid_started_at, agent, pipe)
SELECT id, task, lane, kind, state, end_reason, session, started_at, ended_at, history_id, effort,
  effort_used, holder_pid, holder_started_at, pid, pid_started_at,
  (SELECT json_extract(body, '$.agent') FROM history WHERE history.id = runs.history_id),
  (SELECT json_extract(body, '$.pipe') FROM history WHERE history.id = runs.history_id)
FROM runs;
DROP TABLE runs;
ALTER TABLE runs_new RENAME TO runs;
CREATE INDEX runs_task ON runs (task);
CREATE INDEX runs_state ON runs (state);

CREATE TABLE run_tokens_new (
  hash       TEXT PRIMARY KEY,
  run        TEXT NOT NULL,
  task       TEXT,
  turn       INTEGER NOT NULL,
  issued_at  TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
INSERT INTO run_tokens_new SELECT hash, run, task, turn, issued_at, revoked_at FROM run_tokens;
DROP TABLE run_tokens;
ALTER TABLE run_tokens_new RENAME TO run_tokens;
CREATE INDEX run_tokens_run ON run_tokens (run);

CREATE TABLE usage_new (
  run         TEXT PRIMARY KEY,
  task        TEXT,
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
INSERT INTO usage_new SELECT run, task, lane, pool, goal, effort_used, unit, source, amounts, at,
  history_id FROM usage;
DROP TABLE usage;
ALTER TABLE usage_new RENAME TO usage;
CREATE INDEX usage_pool ON usage (pool, at);

DROP TABLE IF EXISTS agents;
DROP TABLE IF EXISTS projects;

-- Cache: every person and process ever created, retired ones included, so a name is never used
-- again. `creator` is `you`, `person:<name>` or `process:<name>`; `actor` the row's actor.
CREATE TABLE agents (
  name        TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('person', 'process')),
  creator     TEXT NOT NULL,
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  retired_at  TEXT,
  retired_by  TEXT,
  history_id  TEXT NOT NULL
) STRICT;
CREATE INDEX agents_creator ON agents (creator);

-- Cache: every project added, with its folder and who added it.
CREATE TABLE projects (
  name        TEXT PRIMARY KEY,
  path        TEXT,
  creator     TEXT NOT NULL,
  actor       TEXT NOT NULL,
  added_at    TEXT NOT NULL,
  history_id  TEXT NOT NULL
) STRICT;

-- Filled from history, as a rebuild fills them.
INSERT OR REPLACE INTO agents (name, kind, creator, actor, created_at, history_id)
SELECT json_extract(body, '$.name'), substr(type, 1, instr(type, '.') - 1),
  coalesce(json_extract(body, '$.creator'), 'you'), actor, at, id
FROM history WHERE type IN ('person.created', 'process.created') AND json_extract(body, '$.name') IS NOT NULL
ORDER BY machine, seq;
UPDATE agents SET
  retired_at = (SELECT at FROM history WHERE type IN ('person.retired', 'process.retired')
    AND json_extract(body, '$.name') = agents.name ORDER BY machine, seq DESC LIMIT 1),
  retired_by = (SELECT actor FROM history WHERE type IN ('person.retired', 'process.retired')
    AND json_extract(body, '$.name') = agents.name ORDER BY machine, seq DESC LIMIT 1);
INSERT OR REPLACE INTO projects (name, path, creator, actor, added_at, history_id)
SELECT json_extract(body, '$.name'), json_extract(body, '$.path'),
  coalesce(json_extract(body, '$.creator'), 'you'), actor, at, id
FROM history WHERE type = 'project.added' AND json_extract(body, '$.name') IS NOT NULL
ORDER BY machine, seq;
