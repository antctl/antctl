# The smoke benchmark (P26 point 15)

Four setups do the same task; the stop rule (core-design section 16 step 8) compares them. Run by hand, one task
at a time, after `pnpm build` and `node scripts/flow-e2e.mjs`.

## A task folder

```
scripts/bench/tasks/<id>/
  task.md     the prompt every setup gets, as written (the subagents setup adds one line allowing subagents)
  accept/     acceptance tests, kept OUTSIDE the worktrees; the same layout as the repo
              (accept/test/foo.test.ts is copied to test/foo.test.ts); only *.test.ts|mjs|js are run
  base        one line: the commit (or ref) of this repo the task starts from
```

Write the acceptance tests first, against the base commit (they must fail there).

## Running

```
node scripts/bench/run.mjs --task <id> [--setups flow,opus,subagents,loop] [--dry-run] [--keep]
                           [--opus-model <full id>] [--sonnet-model <full id>]
node scripts/bench/score.mjs [--task <id>]
node scripts/flow-e2e.mjs [--keep]
```

- `--dry-run` prints each setup's plan and makes no model call and no worktree.
- Per setup: a fresh git worktree of this repo at `base` in the OS temp folder (its `node_modules` linked from this
  checkout); the setup; then the acceptance tests are copied in and run with `pnpm vitest run <files>`; then the
  worktree and the branches it made are removed (`--keep` leaves it).
- Results: `results/<task>/<setup>.json` (money, tokens, turns, wall time, rounds, you-steps, acceptance per test,
  notes), `<setup>.diff` (the worktree against base, before the tests went in) and `<setup>.vitest.json`.
- Models are pinned per call with `--opus-model` and `--sonnet-model`; the default is the aliases `opus` and
  `sonnet`, so pass full ids when you want a fixed model. The flow's lanes (`claude-code/opus`, `claude-code/sonnet`
  in `flows/plan-build-review.toml`) follow the colony's lane list.
- Cold caches: every call is its own session (`--no-session-persistence`); nothing is resumed between setups.

## The setups

| Setup | What runs |
|---|---|
| `flow` | A throwaway colony with the worktree as its project; `flows/plan-build-review.toml` (plan on Opus, build on Sonnet, `pnpm typecheck`, review on Opus, at most 2 rounds); a `you` step would be answered yes by the script. The flow's branch is merged into the worktree afterwards. |
| `opus` | One headless Claude Code Opus prompt, all tools. |
| `subagents` | The same, told it may use its own subagents. |
| `loop` | Three headless calls in a shell loop: plan (Opus, read), build (Sonnet, edit), review (Opus, read; last line `VERDICT: pass\|fail`), at most 2 build/review rounds, each given the earlier outputs. |

Headless calls use `claude -p --output-format json --permission-mode bypassPermissions --permission-prompts none
--setting-sources "" --strict-mcp-config --no-session-persistence`, the flags antctl's own background runs use.

## What it costs

About $8 of Claude quota for three tasks of about 25 calls each ($13 with a larger task), so about $2.5 to $4 per
task for the four setups. The flow setup also takes up to 90 minutes of wall time at most. `flow-e2e.mjs` is a few
Haiku turns: a few cents. `score.mjs` and `--dry-run` cost nothing.

## Scoring is blind

The acceptance tests live in `tasks/<id>/accept/`, outside every worktree, and are copied in only after a setup has
finished, so no setup can read them. Pass/fail is per test, from vitest's JSON report. Attention counts a scripted
confirm as 0; `score.mjs` prints the flow's number of `you` steps and the rule holds only at 0.

## Known gaps

- Tool calls: the headless JSON gives turns (`num_turns`), not tool calls. The flow's cost is split per step
  (`flow_steps`, from `flow show --json`), with turns and answer follow-ups per entry.
- A flow run that held or had an entry error keeps its colony in `results/<task>/flow-colony/` (not committed).
- `quota share` per accepted change is not read; money per accepted change is.
