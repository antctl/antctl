-- The credentials a run was given, by name (ADR-0012 §7, FR-07.11; P08 point 0.7): recorded on
-- `run.started` as `credentials`, which is their use; `status <agent>` and a goal's runs show them.
ALTER TABLE runs ADD COLUMN credentials TEXT;
