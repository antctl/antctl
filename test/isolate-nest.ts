// Runs before each test file (vitest `setupFiles`): the nest, your per-user antctl folder with the
// list of colonies you've opened and the colonies made by name (FR-15.21, ADR-0033 point 7), points
// at a fresh temp folder, so no test reads or writes the real one. Commands run in this process
// with `process.env`, and the processes tests start with it, all see the override.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { NEST_ENV } from '../src/name.js';

const dir = mkdtempSync(path.join(tmpdir(), 'antctl-nest-'));
process.env[NEST_ENV] = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
