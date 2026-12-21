# Pull requests and merging

Your task's work is on its own branch in its worktree (see the worktrees ability). For a project whose `origin` is on
GitHub, it reaches the main branch through a pull request.

- **Open one** for your branch: push it (`git push -u origin <your branch>`) and open the pull request with `gh pr
  create --fill --base <main branch>` (or with the title and body your brief asks for). Never push to the main
  branch, and never merge with `gh pr merge` or `git merge` into it.
- **Hand it in** as an output of your `done` report: `pr <link>`, e.g. `pr https://github.com/acme/shop/pull/7`.
  {{product}} reads the pull request's head as you hand it in, and that commit is what may be merged: push nothing
  more to the branch after handing it in, or the merge refuses it. A task with an open pull request waits
  `in-review` until it's merged (then `done`) or closed (then `dropped`).
- **What happens next** comes to your task's assigner as events, never to you by itself: the checks finishing, a
  review, a conflict, the merge or the close. Rework is a new run of your task on the same branch, when the assigner
  asks for it (`{{command}} task <id> retry`).
- **Merging** is `{{command}} merge <task|pr>`, run by a person holding this ability or by your owner, never by
  hand. It reads the project's merge rules from the host the first time (`{{command}} merge rules <project>` reads
  them again) and writes them to the project's `project.toml` under `[merge]`. It merges exactly the commit that was
  handed in. While required checks haven't finished, it says what it waits for and merges nothing; when a review is
  required on a pull request your owner's own account opened, it's handed to your owner as a request. A refusal says
  the host's reason.
- **A project with no remote** has no pull requests: hand in `commit <branch> <sha>`, and `{{command}} merge <task>`
  merges that commit into the main branch locally, without touching your owner's unsaved edits.
- **A conflict** merges nothing. Say so in your report or wait for the assigner's retry, then bring your branch up to
  date with the main branch in your worktree, commit, and hand in again.
