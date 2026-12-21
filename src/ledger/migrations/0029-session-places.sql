-- A place per session (P46). Every agent session is its own: when it last called antctl
-- (`last_active_at`, from `session.active` rows), its name from the terminal manager (`name`, from
-- `session.name`), and where a question with no live session of its own was sent and stays
-- (`requests.routed_to`, from `session.routed`). Caches like the rest, rebuilt from the `session.*`
-- rows; the sessions and requests already there have none (a session's last activity is its start).
ALTER TABLE sessions ADD COLUMN last_active_at TEXT;
ALTER TABLE sessions ADD COLUMN name TEXT;
ALTER TABLE requests ADD COLUMN routed_to TEXT;
