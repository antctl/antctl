-- A message to a run (P33 point 1, FR-10.27, ADR-0024): an `inbox.item` routed `run` names the run
-- it's for in `to_run`. A cache like the rest of `inbox`, rebuilt from the `inbox.item` rows; the
-- items already there have none.
ALTER TABLE inbox ADD COLUMN to_run TEXT;
CREATE INDEX inbox_to_run ON inbox (to_run);
