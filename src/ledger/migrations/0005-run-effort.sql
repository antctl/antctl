-- Each run's effort (ADR-0017, FR-08.24, P04 phase 6): the level asked for and the level used (NULL
-- when the lane lists none), from its `run.started` row. Built from history here, so an older
-- ledger or snapshot gets it too; runs started before efforts have neither.
ALTER TABLE runs ADD COLUMN effort TEXT;
ALTER TABLE runs ADD COLUMN effort_used TEXT;
UPDATE runs SET
  effort = (SELECT json_extract(body, '$.effort') FROM history WHERE history.id = runs.history_id),
  effort_used = (SELECT json_extract(body, '$.effort_used') FROM history WHERE history.id = runs.history_id);
