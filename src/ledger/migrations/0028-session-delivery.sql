-- Telling the main session (P42 point 4). The terminal a session runs in, in a terminal manager
-- (`session.started` or `session.terminal`; none for a session from before or outside one), and what
-- each session was told: one row per (session, item, how), where the item is a request's id and
-- `how` is `delivered` (typed into its terminal) or `seen` (printed to it as the banner). A cache,
-- rebuilt from the `session.*` rows.
ALTER TABLE sessions ADD COLUMN terminal TEXT;

CREATE TABLE session_told (
  session TEXT NOT NULL,
  item    TEXT NOT NULL,
  how     TEXT NOT NULL,
  at      TEXT NOT NULL,
  PRIMARY KEY (session, item, how)
) STRICT, WITHOUT ROWID;
CREATE INDEX session_told_item ON session_told (item);
