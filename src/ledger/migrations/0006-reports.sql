-- Reports and their outputs (ADR-0025, FR-10.09, FR-10.12, P04 phase 7). History holds the truth: one
-- `run.report` row per run, redacted. These tables are caches of it, written in the same transaction
-- and rebuilt from it at any time; each output is a row of its own.

-- Cache: each run's report; `via` is `command` (`antctl report`) or `output` (the fallback).
CREATE TABLE reports (
  run        TEXT PRIMARY KEY,
  task       TEXT NOT NULL,
  status     TEXT,
  summary    TEXT,
  unsure     TEXT,
  next       TEXT,
  via        TEXT,
  at         TEXT NOT NULL,
  history_id TEXT NOT NULL
) STRICT;
CREATE INDEX reports_task ON reports (task);

-- Cache: a report's outputs, in the order given.
CREATE TABLE report_outputs (
  run   TEXT NOT NULL,
  n     INTEGER NOT NULL,
  type  TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (run, n)
) STRICT;

INSERT OR REPLACE INTO reports (run, task, status, summary, unsure, next, via, at, history_id)
SELECT json_extract(body, '$.run'), json_extract(body, '$.task'), json_extract(body, '$.status'),
       json_extract(body, '$.summary'), json_extract(body, '$.unsure'), json_extract(body, '$.next'),
       json_extract(body, '$.via'), at, id
FROM history
WHERE type = 'run.report' AND json_extract(body, '$.run') IS NOT NULL
  AND json_extract(body, '$.task') IS NOT NULL
ORDER BY at, machine, seq;

INSERT OR REPLACE INTO report_outputs (run, n, type, value)
SELECT r.run, o.key, json_extract(o.value, '$.type'), json_extract(o.value, '$.value')
FROM reports r
JOIN history h ON h.id = r.history_id
JOIN json_each(h.body, '$.outputs') o
WHERE json_extract(o.value, '$.type') IS NOT NULL AND json_extract(o.value, '$.value') IS NOT NULL;
