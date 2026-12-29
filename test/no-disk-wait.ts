// Runs before each test file of the first pass: the colonies tests make are thrown away, so their
// ledgers don't wait for the disk at every write. The processes a test starts inherit it. A test
// file about lost power, locks, backups or crashes takes it away again, at its top:
// `delete process.env[NO_DISK_WAIT_ENV]`. The timing tests (the second pass) never have it.
import { NO_DISK_WAIT_ENV } from '../src/name.js';

process.env[NO_DISK_WAIT_ENV] = '1';
