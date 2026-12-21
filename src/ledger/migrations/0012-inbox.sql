-- Inboxes, messages and requests (ADR-0024, ADR-0026; FR-10.15–FR-10.24, FR-12.20; P06 phase 4).
-- History holds the truth: `inbox.item` rows (anything for someone: you, a person or a process),
-- `message.sent`, `request.raised`, `request.answered`, `request.withdrawn`, and what a retire
-- passes on. `inbox` and `requests` are caches of them, holding no text: a listing reads the row an
-- item is about. `inbox_state` is bookkeeping, never rebuilt: an item's delivery state (none is
-- `pending`), how often it was handed out, the run it went to, and when you dismissed it.

DROP TABLE IF EXISTS inbox;
CREATE TABLE inbox (
  id         TEXT PRIMARY KEY,
  recipient  TEXT NOT NULL,          -- `you`, `person:<name>` or `process:<name>`
  goal       TEXT,
  task       TEXT,
  kind       TEXT NOT NULL,          -- message, request, answer, report, escalation, alert, notice
  priority   TEXT NOT NULL,
  about      TEXT NOT NULL,          -- the history row it's about
  sender     TEXT NOT NULL,
  by_run     TEXT,                   -- the run that wrote what it's about, if any
  route      TEXT,                   -- `task`: it goes with its task's live or next run
  request    TEXT,
  created_at TEXT NOT NULL,
  history_id TEXT NOT NULL
) STRICT;
CREATE INDEX inbox_recipient ON inbox (recipient);
CREATE INDEX inbox_task ON inbox (task);

CREATE TABLE IF NOT EXISTS inbox_state (
  item         TEXT PRIMARY KEY,
  state        TEXT NOT NULL,        -- pending, delivered, consumed, failed
  attempts     INTEGER NOT NULL DEFAULT 0,
  run          TEXT,
  dismissed_at TEXT,
  updated_at   TEXT NOT NULL
) STRICT;

DROP TABLE IF EXISTS requests;
CREATE TABLE requests (
  id          TEXT PRIMARY KEY,
  asker       TEXT NOT NULL,         -- `you`, an agent, or the run when it has no agent
  addressee   TEXT NOT NULL,         -- `you` or `person:<name>`
  goal        TEXT,
  task        TEXT,
  run         TEXT,
  priority    TEXT NOT NULL,
  state       TEXT NOT NULL,         -- open, answered, withdrawn
  answered_by TEXT,
  answer_row  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  history_id  TEXT NOT NULL
) STRICT;
CREATE INDEX requests_task ON requests (task);
CREATE INDEX requests_addressee ON requests (addressee);
