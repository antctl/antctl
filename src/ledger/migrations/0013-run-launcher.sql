-- A run's launcher (ADR-0020, P06 phase 5): every agent runs under one, and its pid and start time
-- go on the run's `run.process` rows beside the turn's agent, so the tree walk and the leftovers
-- know both.
ALTER TABLE runs ADD COLUMN launcher_pid INTEGER;
ALTER TABLE runs ADD COLUMN launcher_started_at TEXT;
