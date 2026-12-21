-- A process's own goal (ADR-0026, FR-11.19, P06 phase 11): a standing one for an ongoing process,
-- one goal for a one-time process, made at its first firing. `goal.created` names the process and
-- its mode; the goals cache keeps them, so a one-time process's goal closes `done` when its task is
-- final, and a process's goal tells its planner nothing when a firing's task ends.
ALTER TABLE goals ADD COLUMN process TEXT;
ALTER TABLE goals ADD COLUMN process_mode TEXT;
