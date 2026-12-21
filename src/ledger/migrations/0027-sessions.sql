-- The tree of who started whom (P38 points 1–3). A cache of the `session.*` rows, rebuilt from them:
-- the agent sessions you work in that called antctl from outside every run, one row per session
-- (`key` recognises the same session again), the folder it called from, its agent tool and process.
-- `main` marks the folder's main session: one live row per folder.
DROP TABLE IF EXISTS sessions;
CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  key        TEXT NOT NULL,
  folder     TEXT NOT NULL,
  tool       TEXT NOT NULL,
  pid        INTEGER,
  main       INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  history_id TEXT NOT NULL
) STRICT;
CREATE INDEX sessions_folder ON sessions (folder, ended_at);
CREATE INDEX sessions_key ON sessions (key);

-- A task started from outside belongs to the main session that was open (`session`); one started
-- from a run records that run's task (`started_by`). Both are read from the `task.created` row. The
-- rows from before have neither.
ALTER TABLE tasks ADD COLUMN session TEXT;
ALTER TABLE tasks ADD COLUMN started_by TEXT;
CREATE INDEX tasks_started_by ON tasks (started_by);

-- A question to the agent that started the asker (`to_task`) and the agents it passed through on
-- the way up (`chain`, a JSON list of task ids); none for a request to you or a person by name.
ALTER TABLE requests ADD COLUMN to_task TEXT;
ALTER TABLE requests ADD COLUMN chain TEXT NOT NULL DEFAULT '[]';
