-- A run's processes (ADR-0020, FR-11.11, FR-11.12, P04 phase 10): the command serving it (its
-- holder, from `run.started`) and its latest turn's agent process (from `run.process`), each with
-- its pid and start time, so a run whose command is gone is found and ended. Runs started before
-- have neither.
ALTER TABLE runs ADD COLUMN holder_pid INTEGER;
ALTER TABLE runs ADD COLUMN holder_started_at TEXT;
ALTER TABLE runs ADD COLUMN pid INTEGER;
ALTER TABLE runs ADD COLUMN pid_started_at TEXT;

-- A lane's two pauses are separate facts (FR-08.08, ADR-0017): yours (`lane pause`) and one after
-- an adapter failure, each from the `pauses` of its latest `lane.state` row. On rows from before,
-- the harness (`core`) paused a lane only after an adapter failure, and any other pause was yours.
ALTER TABLE lane_states ADD COLUMN paused_by_you INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lane_states ADD COLUMN paused_by_adapter INTEGER NOT NULL DEFAULT 0;
UPDATE lane_states SET
  paused_by_you = (state = 'paused' AND actor <> 'core'),
  paused_by_adapter = (state = 'paused' AND actor = 'core');
