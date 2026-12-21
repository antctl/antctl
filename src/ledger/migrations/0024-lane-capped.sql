-- A lane above its agent tool's cap is `capped` (FR-08.08, FR-08.27): a fact of its own, kept with
-- the others, from the `capped` of its latest `lane.state` row. The state's check takes the new
-- state, so the table is made again with every row as it was.
CREATE TABLE lane_states_new (
  lane              TEXT PRIMARY KEY,
  state             TEXT NOT NULL CHECK (state IN ('ready', 'disabled', 'out-of-quota', 'paused', 'capped')),
  history_id        TEXT NOT NULL,
  actor             TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  until             TEXT,
  paused_by_you     INTEGER NOT NULL DEFAULT 0,
  paused_by_adapter INTEGER NOT NULL DEFAULT 0,
  installed         INTEGER,
  quota             TEXT NOT NULL DEFAULT 'fine',
  capped            INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT INTO lane_states_new
  (lane, state, history_id, actor, updated_at, until, paused_by_you, paused_by_adapter, installed, quota)
SELECT lane, state, history_id, actor, updated_at, until, paused_by_you, paused_by_adapter, installed, quota
FROM lane_states;
DROP TABLE lane_states;
ALTER TABLE lane_states_new RENAME TO lane_states;
