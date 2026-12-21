-- A desk run that is one `antctl ask` turn (P11 point 0.5): recorded on `run.started` as `ask`.
ALTER TABLE runs ADD COLUMN ask INTEGER NOT NULL DEFAULT 0;
