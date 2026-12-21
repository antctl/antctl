// The fake remote host for P08 phases 8 and 9 (point 0.17): a fake `gh` answering from a JSON state
// file the test changes, and scratch repositories whose `origin` reads as a GitHub URL while git's
// `insteadOf` sends every fetch and push to a bare repository in the test's temporary folder. No
// test reaches the network or a real repository.
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ghRunner, type Gh } from '../src/host-api/github.js';
import { allowedEnvironment } from '../src/proc/env.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { git, scratchRepo } from './repo-helpers.js';

export const FAKE_GH = path.join(REPO_DIR, 'test', 'fixtures', 'fake-gh.mjs');

/** The GitHub URL the scratch repositories' `origin` reads as. */
export const GITHUB_URL = 'https://github.com/acme/shop.git';

export interface FakeHost {
  /** The state file. */
  file: string;
  /** \`gh\` for the harness: the fake, with the state file in its environment. */
  gh: Gh;
  read(): FakeState;
  change(fn: (state: FakeState) => void): void;
  /** Each call made so far: its arguments and the token it was given. */
  calls(): { args: string[]; token: string | null }[];
}

export interface FakePull {
  number: number;
  state: 'open' | 'closed';
  merged?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string;
  title?: string;
  html_url: string;
  user?: { login: string };
  head: { ref: string; sha: string };
  base?: { ref: string };
}

export interface FakeRepo {
  default_branch?: string;
  allow_merge_commit?: boolean;
  allow_squash_merge?: boolean;
  allow_rebase_merge?: boolean;
  pulls?: Record<string, FakePull>;
  checks?: Record<string, { name: string; status: string; conclusion: string | null }[]>;
  reviews?: Record<
    string,
    { id: number; state: string; user: { login: string }; body: string; commit_id: string }[]
  >;
  rules?: Record<string, unknown[]>;
  protection?: Record<string, unknown>;
  refuseMerge?: string;
  refuseOnce?: boolean;
}

export interface FakeState {
  user?: string;
  fail?: 'network' | 'login';
  delayMs?: number;
  repos: Record<string, FakeRepo>;
}

/** A fake host with `state`, its `gh` run by this Node with no PATH lookup. */
export function fakeHost(state: FakeState = { repos: { 'acme/shop': {} } }): FakeHost {
  const file = path.join(tempDir(), 'gh-state.json');
  writeFileSync(file, JSON.stringify(state, null, 2));
  const env = {
    ...allowedEnvironment(DEFAULT_SETTINGS.runs.baseEnvironment, process.env),
    FAKE_GH_STATE: file,
  };
  const read = (): FakeState => JSON.parse(readFileSync(file, 'utf8')) as FakeState;
  return {
    file,
    gh: ghRunner(env, { program: process.execPath, prefix: [FAKE_GH], via: FAKE_GH }),
    read,
    change(fn) {
      const next = read();
      fn(next);
      writeFileSync(file, JSON.stringify(next, null, 2));
    },
    calls() {
      const log = `${file}.calls.jsonl`;
      if (!existsSync(log)) return [];
      return readFileSync(log, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { args: string[]; token: string | null });
    },
  };
}

/**
 * A scratch repository on `main` whose `origin` reads as `GITHUB_URL`, with git's `insteadOf`
 * pointing every fetch and push at its bare repository beside it.
 */
export function githubRepo(files: Record<string, string> = {}): {
  repo: string;
  origin: string;
  first: string;
} {
  const made = scratchRepo(files);
  git(made.repo, 'remote', 'set-url', 'origin', GITHUB_URL);
  git(made.repo, 'config', `url.${made.origin.replace(/\\/g, '/')}.insteadOf`, GITHUB_URL);
  // A check that nothing reaches the network: the fetch goes to the bare repository.
  git(made.repo, 'fetch', '--quiet', 'origin');
  return made;
}

/** A pull request of acme/shop for the fake host. */
export function pull(
  number: number,
  ref: string,
  sha: string,
  extra: Partial<FakePull> = {},
): FakePull {
  return {
    number,
    state: 'open',
    merged: false,
    mergeable: true,
    mergeable_state: 'clean',
    title: `pull request ${number}`,
    html_url: `https://github.com/acme/shop/pull/${number}`,
    user: { login: 'someone' },
    head: { ref, sha },
    base: { ref: 'main' },
    ...extra,
  };
}
