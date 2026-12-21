-- Lessons (FR-02.03, FR-02.04; P09 point 0.1 and phase 1): a cache of the `lesson.*` rows, rebuilt
-- from them (ADR-0028). Each lesson's id, which it keeps wherever it moves, its file in your colony,
-- its person, review state, the origin of the row that wrote it, its project tag, task, run, title
-- and when it was added; `gone_at` once its file is deleted. What counts for a decision (a lesson's
-- origin) is read from history, never from here. A cache: a ledger migrated again rebuilds it.
DROP TABLE IF EXISTS lessons;
CREATE TABLE lessons (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  person TEXT NOT NULL,
  status TEXT NOT NULL,
  origin TEXT NOT NULL,
  project TEXT,
  task TEXT,
  run TEXT,
  title TEXT NOT NULL,
  added_at TEXT NOT NULL,
  gone_at TEXT,
  history_id TEXT NOT NULL
) STRICT;
CREATE INDEX lessons_path ON lessons (path);
CREATE INDEX lessons_person ON lessons (person);
