-- Each file's size and modified time as the recorder last saw them, so unchanged files aren't read
-- again (ADR-0029 point 4, P01 phase 7). Cache: NULL until the file is seen, and after a rebuild.
ALTER TABLE file_latest ADD COLUMN size INTEGER;
ALTER TABLE file_latest ADD COLUMN mtime_ms REAL;
