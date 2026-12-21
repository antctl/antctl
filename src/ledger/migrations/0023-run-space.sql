-- A desk's space (P12 point 0.4, ADR-0020): the folder `antctl desk` or `ask` was run in, where
-- its tool works; recorded on `run.started` as `space`. The last desk session is kept per space and
-- lane for `--continue`. None on other runs.
ALTER TABLE runs ADD COLUMN space TEXT;
CREATE INDEX runs_desk_space ON runs (kind, space, lane);
