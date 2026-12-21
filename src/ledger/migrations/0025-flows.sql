-- Flows, the smallest engine (core-design section 5, P26 point 2). History holds the truth: the
-- `flow.*` rows. These tables are caches of it, each written in the same transaction as its history
-- row and rebuilt from it at any time (`flow_cost` with the usage caches, the rest with the flow
-- tables). SQLite can't change a table's constraints later, so every key and column the later steps
-- (forks, joins, drivers, edits) need is here from the start.
--
-- No column in a key may be NULL, since SQLite takes two NULLs as different: `from_entry` and
-- `branch` are `''` when they're empty. `seq` is the history row's `seq`: "the latest" and the
-- order edits and outputs apply in go by it, never by `rowid`.

-- A flow run: a goal in flow mode, pinned to one version of its flow. `input` is the text it was
-- started with (redacted), `input_kind` `text` or `file`. `state` is `starting`, `running`, `held`,
-- `draining` (steps done, side tasks open) or `ended`, with `why`. `pin` is a version hash that
-- live edits leave alone; `driver`, `epoch` and `parent_entry` are for the drivers and sub-flows.
CREATE TABLE flow_runs (
  id           TEXT PRIMARY KEY,
  goal         TEXT NOT NULL,
  flow         TEXT NOT NULL,
  version      TEXT NOT NULL,
  pin          TEXT NOT NULL DEFAULT '',
  input        TEXT NOT NULL DEFAULT '',
  input_kind   TEXT NOT NULL DEFAULT 'text' CHECK (input_kind IN ('text', 'file')),
  project      TEXT,
  parent_entry TEXT NOT NULL DEFAULT '',
  driver       TEXT NOT NULL DEFAULT 'harness',
  epoch        INTEGER NOT NULL DEFAULT 0,
  state        TEXT NOT NULL CHECK (state IN ('starting', 'running', 'held', 'draining', 'ended')),
  why          TEXT NOT NULL DEFAULT '',
  started_by   TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  history_id   TEXT NOT NULL
) STRICT;
CREATE INDEX flow_runs_goal ON flow_runs (goal);
CREATE INDEX flow_runs_state ON flow_runs (state);

-- A flow run's cost so far, from its goal's usage rows: `money` as the tool reported it (USD),
-- `tokens` as input + output + reasoning + cache, `quota` in the pool's unit (tokens or runs),
-- unweighted. `warned` is set once a cost warning was told to you.
CREATE TABLE flow_cost (
  run    TEXT PRIMARY KEY,
  money  REAL NOT NULL DEFAULT 0,
  tokens REAL NOT NULL DEFAULT 0,
  quota  REAL NOT NULL DEFAULT 0,
  warned INTEGER NOT NULL DEFAULT 0
) STRICT;

-- A flow's versions: the file's text (`blob`) under its hash, once per (flow, hash). `valid` is
-- whether the checker found no errors when it was recorded.
CREATE TABLE flow_versions (
  flow        TEXT NOT NULL,
  hash        TEXT NOT NULL,
  blob        TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  valid       INTEGER NOT NULL DEFAULT 1,
  seq         INTEGER NOT NULL,
  history_id  TEXT NOT NULL,
  PRIMARY KEY (flow, hash)
) STRICT;
CREATE INDEX flow_versions_latest ON flow_versions (flow, seq);

-- Live edits of a running flow, in the order they apply (by `seq`).
CREATE TABLE flow_edits (
  run        TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  patch      TEXT NOT NULL,
  by         TEXT NOT NULL,
  at         TEXT NOT NULL,
  history_id TEXT NOT NULL,
  PRIMARY KEY (run, seq)
) STRICT;

-- An entry: a step entered once. Its task is `task` (`tasks.flow_entry` points back). `pass` and `n`
-- count the step's passes and entries in the run; `from_entry` is the entry it came from (`''` for
-- the first), `via` the answer or edge that led here. `retry` counts the entry's errors so far
-- (`on_error`). `branch`, `fork` and `carried_from` are for forks and joins; `due_at` holds the
-- step's `timeout` deadline.
CREATE TABLE flow_entries (
  id           TEXT PRIMARY KEY,
  run          TEXT NOT NULL,
  step         TEXT NOT NULL,
  pass         INTEGER NOT NULL,
  n            INTEGER NOT NULL,
  task         TEXT NOT NULL,
  from_entry   TEXT NOT NULL DEFAULT '',
  via          TEXT NOT NULL DEFAULT '',
  branch       TEXT NOT NULL DEFAULT '',
  fork         TEXT NOT NULL DEFAULT '',
  retry        INTEGER NOT NULL DEFAULT 0,
  carried_from TEXT NOT NULL DEFAULT '',
  due_at       TEXT,
  created_at   TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  history_id   TEXT NOT NULL,
  UNIQUE (run, from_entry, step, branch),
  UNIQUE (run, step, n)
) STRICT;
CREATE INDEX flow_entries_run ON flow_entries (run, seq);
CREATE INDEX flow_entries_task ON flow_entries (task);
CREATE INDEX flow_entries_due ON flow_entries (due_at) WHERE due_at IS NOT NULL;

-- An entry's answer, once (UNIQUE). `source` is how it came: the report, a command's exit, a
-- timeout, a reserved answer (`blocked`), an error, or a move of the task from outside a run's end.
-- `raw` is the redacted tail of what the answer was read from. A later answer for the entry is
-- recorded in history as `late` and ignored here, counted in `late`.
CREATE TABLE flow_answers (
  entry      TEXT NOT NULL UNIQUE,
  run        TEXT NOT NULL,
  answer     TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('report', 'exit', 'timeout', 'reserved', 'error', 'move')),
  raw        TEXT NOT NULL DEFAULT '',
  at         TEXT NOT NULL,
  late       INTEGER NOT NULL DEFAULT 0,
  seq        INTEGER NOT NULL,
  history_id TEXT NOT NULL
) STRICT;
CREATE INDEX flow_answers_run ON flow_answers (run, seq);

-- What the steps gave: one row per output, in the order written (by `seq`). `kind` is `text` (the
-- text is `value`) or `file` (`value` is the path); `bytes` its size.
CREATE TABLE flow_outputs (
  run        TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  name       TEXT NOT NULL,
  entry      TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('text', 'file')),
  value      TEXT NOT NULL,
  bytes      INTEGER NOT NULL DEFAULT 0,
  history_id TEXT NOT NULL,
  PRIMARY KEY (run, seq)
) STRICT;
CREATE INDEX flow_outputs_name ON flow_outputs (run, name, seq);

-- An entry's task points back at its entry; a goal in flow mode at its flow run; a report keeps the
-- answer it gave, so a crash between the report and the run's end loses nothing (P20 recovery).
ALTER TABLE tasks ADD COLUMN flow_entry TEXT NOT NULL DEFAULT '';
ALTER TABLE goals ADD COLUMN flow_run TEXT NOT NULL DEFAULT '';
ALTER TABLE reports ADD COLUMN answer TEXT;
CREATE INDEX tasks_flow_entry ON tasks (flow_entry) WHERE flow_entry <> '';
CREATE INDEX goals_flow_run ON goals (flow_run) WHERE flow_run <> '';
