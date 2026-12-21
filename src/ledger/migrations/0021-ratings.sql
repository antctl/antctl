-- Your ratings of tasks (FR-13.15; P10 point 0.13 and phase 4): a cache of the `task.rated` rows,
-- rebuilt from them (ADR-0028). Each task's latest rating (`good` or `bad`), why, and when; a later
-- rating replaces an earlier one. The scorecard reads it with the tasks, runs and reports caches.
DROP TABLE IF EXISTS ratings;
CREATE TABLE ratings (
  task       TEXT PRIMARY KEY,
  rating     TEXT NOT NULL CHECK (rating IN ('good', 'bad')),
  why        TEXT,
  at         TEXT NOT NULL,
  history_id TEXT NOT NULL
) STRICT;

INSERT OR REPLACE INTO ratings (task, rating, why, at, history_id)
SELECT json_extract(body, '$.task'), json_extract(body, '$.rating'), json_extract(body, '$.why'),
       at, id
FROM history
WHERE type = 'task.rated' AND json_extract(body, '$.task') IS NOT NULL
  AND json_extract(body, '$.rating') IN ('good', 'bad')
ORDER BY at, machine, seq;
