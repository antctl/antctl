# Hand a change in for review

Your prompt says where you work: a worktree on your task's branch (the project's folder has version control), or the
project's own folder (it has none). Follow the part that fits.

## With version control (a worktree)

1. Commit your work on your task's branch, with a message that says what changed and why. Check that the worktree is
   clean (`git status`).
2. **A project with a remote on the host:** push the branch (`git push -u origin <branch>`) and open a pull request
   for it (`gh pr create --fill --base <main-branch>`). It's authored by the host identity you hold, when your owner
   gave you one (`knowledge/host-identity.md` of the `coding/merging` example), else by your owner's own login.
   **A project with no remote:** there's nothing to push; your commit is what's reviewed.
3. Give the review to the reviewer, as part of your task; its lane is picked from another vendor's first:
   `{{command}} assign reviewer --part-of <task> --reviews <task> --task "Review the change for <what>"
   --done-when "A verdict per commit handed in" --effort high`.
4. Hand in your report with the change as an output, `pr <link>` for a pull request, or `commit <branch> <sha>` with
   the branch's head (`git rev-parse HEAD`): `{{command}} report --status done --summary "<what changed, which tests
   ran>" --outputs "commit <branch> <sha>" --unsure none --next "the reviewer reviews and merges"`.
5. Push nothing more to the branch after handing it in: the commit handed in is the one that's merged. Rework comes
   as a new run of your task (a retry), in the same worktree on the same branch.

## Without version control (the project's folder)

1. Work in place: your changes are the project's files as you leave them. There's nothing to commit, push or merge.
   {{product}} records every file you change, add or remove in file history, with its earlier content, so each one
   (or your whole run) can be undone.
2. Give the review to the reviewer, as part of your task:
   `{{command}} assign reviewer --part-of <task> --reviews <task> --task "Review the change for <what>"
   --done-when "A verdict on the files changed" --effort high`.
3. Hand in your report with the files you changed as outputs, one `file <path>` each, so the review starts from
   them: `{{command}} report --status done --summary "<what changed, which tests ran>" --outputs "file <path>; file
   <path>" --unsure none --next "the reviewer reviews the files changed"`. {{product}} adds the full list to your
   report too.
4. Rework comes as a new run of your task (a retry), in the same folder.
