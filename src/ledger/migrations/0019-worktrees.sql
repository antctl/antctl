-- Worktrees (ADR-0013 §1–3, FR-06.01–FR-06.03; P08 point 0.8): a cache of the `worktree.*` rows,
-- rebuilt from them (ADR-0028). Each worktree's folder in yours, its project and repository, whether
-- it's a task's own or a person's reused one, the agent it was made for, the task it belongs to now,
-- its branch and base commit, and when it was removed. A cache: a ledger migrated again from an
-- older version rebuilds it.
DROP TABLE IF EXISTS worktrees;
CREATE TABLE worktrees (
  path TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  agent TEXT,
  task TEXT,
  branch TEXT NOT NULL,
  base TEXT,
  repo TEXT NOT NULL,
  created_at TEXT NOT NULL,
  removed_at TEXT,
  history_id TEXT NOT NULL
);
CREATE INDEX worktrees_task ON worktrees (task);
