# Merging

- **Nobody merges their own pull request.** The person whose task wrote a change never merges it. Only persons with
  the `pull-requests` ability can run `{{command}} merge <task>` at all, so give it to reviewers, not to coders.
- **Who may merge, to start with** (change it as you learn what you trust):
  - the reviewer that approved a commit merges it when the change is under 200 changed lines and touches no
    dependency manifest, CI config or credentials, and nothing under a `migrations/` folder;
  - everything else is the owner's: the reviewer asks with `{{command}} request you "Merge the commit <sha> of task
    <task>?"`, and the owner answers, or merges it with `{{command}} merge <task>`.
- **Only the commit that was approved** is merged, with `--commit <sha>`; a branch that moved after the review goes
  back for another review.
- **The host's own rules come first.** `{{command}} merge rules <project>` reads them into the project's settings
  under `[merge]` (required checks, reviews, who may merge on the host); a merge they refuse is refused, whatever
  this file says.
