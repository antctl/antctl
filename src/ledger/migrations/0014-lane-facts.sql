-- A lane's state is worked out from separate facts (FR-08.08, R02 B7, P06 phase 7): installed and
-- logged in (1, 0, or NULL when doctor hasn't looked), its pool's quota (`fine`, `out` or
-- `probing`), and the two pauses, which 0008 already keeps apart. `state` stays as the cache of the
-- derived state. Rows written before carry only the state, so the facts come from it.
ALTER TABLE lane_states ADD COLUMN installed INTEGER;
ALTER TABLE lane_states ADD COLUMN quota TEXT NOT NULL DEFAULT 'fine';
UPDATE lane_states SET
  installed = CASE state WHEN 'ready' THEN 1 WHEN 'disabled' THEN 0 ELSE NULL END,
  quota = CASE state WHEN 'out-of-quota' THEN 'out' ELSE 'fine' END;

-- A pool may be `probing` (FR-13.18, R02 B6): its gate lets one run through, the run that took it
-- with its start (`probe_run`), cleared when that run ends.
CREATE TABLE pool_states_new (
  pool       TEXT PRIMARY KEY,
  state      TEXT NOT NULL CHECK (state IN ('out', 'probing', 'ready')),
  until      TEXT,
  attempts   INTEGER NOT NULL,
  at         TEXT NOT NULL,
  history_id TEXT NOT NULL,
  probe_run  TEXT
) STRICT;
INSERT INTO pool_states_new (pool, state, until, attempts, at, history_id)
SELECT pool, state, until, attempts, at, history_id FROM pool_states;
DROP TABLE pool_states;
ALTER TABLE pool_states_new RENAME TO pool_states;
