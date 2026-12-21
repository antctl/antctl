-- A run's runtime (ADR-0019, P07 phase 2): picked once at its start and recorded on `run.started`;
-- under a terminal manager, its terminal's address and name, from the `run.terminal` row written
-- when the terminal starts.
ALTER TABLE runs ADD COLUMN runtime TEXT;
ALTER TABLE runs ADD COLUMN terminal TEXT;
ALTER TABLE runs ADD COLUMN terminal_name TEXT;
