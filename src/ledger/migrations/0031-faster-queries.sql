-- Indexes only, so queries stay quick as history grows: runs by when they started and by agent, and
-- a mark for the jobs of the backlog (the `task.created` rows that have `backlog`), so they are found
-- without reading every task's row. No row changes.
CREATE INDEX runs_started ON runs (started_at);
CREATE INDEX runs_agent ON runs (agent);
CREATE INDEX history_backlog ON history (type)
  WHERE type = 'task.created' AND json_extract(body, '$.backlog') IS NOT NULL;
