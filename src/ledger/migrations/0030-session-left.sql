-- A session that left antctl without closing (P48). `left_at` is when it left (from a `session.left`
-- row; a `session.joined` row clears it): the session keeps its row, name and tree root. A cache like
-- the rest, rebuilt from the `session.*` rows; the sessions already there have not left.
ALTER TABLE sessions ADD COLUMN left_at TEXT;
