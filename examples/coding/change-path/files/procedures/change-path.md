# Change a part of the owner's colony

A part is a folder in the owner's colony (`${{env_prefix}}COLONY`): `abilities/`, `adapters/`,
`triggers/`, `commands/`, `output-types/`, `front-doors/`, `hooks/` or `checks/`, each part `<kind folder>/<name>/`.
`{{command}} mods` lists every part, which one is in use, and where it is. A change goes this way, so nothing
half-done is ever live.

1. **Propose or build.** A new feature is proposed first: `{{command}} request you "<the part, what it adds, and
   why>"`, and you build it only after a yes. A small fix is built straight away.
2. **The draft copy,** under `work/`: copy the part's folder (the owner's, or the built-in one `{{command}} mods`
   names when the owner has none) to `work/_changes/<change>/draft/<kind folder>/<name>/` in the owner's colony, and
   change only the copy. `<change>` is a short name for this change. Never edit the live folder.
3. **Review by another vendor.** Write the difference into your outputs folder, `git diff --no-index <live folder>
   <draft folder> > ${{env_prefix}}OUTPUTS/change.diff` (an empty live folder for a new part), and give the review
   to the reviewer, whose lane is picked from another vendor's first: `{{command}} assign reviewer --part-of <task>
   --reviews <task> --task "Review the change to <kind>/<name> in change.diff" --done-when "A verdict on the
   change"`. Wait for it: `{{command}} report --status blocked --summary "waiting for the review" --outputs "file
   change.diff" --unsure none --next "the review" --waits-for "task <review-task>"`. A `changes-requested` verdict
   means another draft and another review.
4. **{{product}}'s own checks in a test copy,** `work/_changes/<change>/test/`, never the owner's colony:
   1. Copy into it, from the owner's colony, `{{command}}.toml`, `lanes.toml` and the part folders (`abilities/`,
      `adapters/`, `triggers/`, `commands/`, `output-types/`, `front-doors/`, `hooks/`, `checks/`); then copy the
      draft over them. Nothing else: no ledger, no persons, no credentials.
   2. Make it a colony of its own, with its own ledger, running no model: `{{command}} --colony <test-copy> init
      --no-check`.
   3. Every part loads: `{{command}} --colony <test-copy> doctor`. A part that doesn't load is a failed check.
   4. One test task on the cheapest lane of each tool the change touches (for an adapter, its tool; otherwise the
      cheapest ready lane): `{{command}} --colony <test-copy> check --lane <lane>`. Never a plain check of every tool.
   A failing check means another draft; say what failed.
5. **Approval by size,** worked out from the change itself (`git diff --no-index --numstat <live folder> <draft
   folder>`):
   - **small:** at most 40 changed lines in at most 3 files, and the manifest's `needs`, `adds` and declared limits
     unchanged;
   - **healing:** the part is switched off or failing in `{{command}} mods`, the change touches only that part's
     files, and the test copy's checks pass where the live part fails.
   A small or healing change goes live with the review's `approve`. Anything else waits for the owner:
   `{{command}} request you "<the change, its size, the review's verdict and the checks>"`.
6. **Going live:** copy the draft's part folder over the live one in the owner's colony. It takes effect at the
   daemon's next cycle, without a restart, and file history keeps the previous version: `{{command}} history <file>`
   lists the changes and undoes one. A part that fails once it's live is switched off by itself, and you're told.
7. **Report** the part, the change's size, the review's verdict, the checks, and whether it went live or waits for
   the owner; then delete `work/_changes/<change>/`.
