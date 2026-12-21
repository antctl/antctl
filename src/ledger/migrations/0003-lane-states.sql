-- Bookkeeping: each lane's current state (FR-08.08, P03 phase 3), a cache of its latest
-- `lane.state` history row, so it can always be rebuilt from history. Built from history here, so
-- an older ledger or snapshot gets it too.
CREATE TABLE lane_states (
  lane       TEXT PRIMARY KEY,
  state      TEXT NOT NULL CHECK (state IN ('ready', 'disabled', 'out-of-quota', 'paused')),
  history_id TEXT NOT NULL,
  actor      TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO lane_states (lane, state, history_id, actor, updated_at)
SELECT lane, state, id, actor, at FROM (
  SELECT json_extract(body, '$.lane') AS lane, json_extract(body, '$.state') AS state, id, actor, at,
    row_number() OVER (
      PARTITION BY json_extract(body, '$.lane') ORDER BY at DESC, machine DESC, seq DESC
    ) AS n
  FROM history WHERE type = 'lane.state'
)
WHERE n = 1 AND lane IS NOT NULL AND state IN ('ready', 'disabled', 'out-of-quota', 'paused');
