-- A run whose writing counts as outside content (ADR-0018, P08 point 0.5): it had `web-search`,
-- `browser` or `computer-use`, or ran on a lane whose agent tool can't turn its own web tools off.
-- Recorded on `run.started` as `external`; every row its calls write is `origin: external`.
ALTER TABLE runs ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
