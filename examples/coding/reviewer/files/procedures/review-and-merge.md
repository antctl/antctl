# Review a change, then merge it or hand it back

1. Read the brief's `Review` part and the task: `{{command}} task <task>`. Note the author: the task's owner. The
   `Review` part says how the work was handed in: as a commit or pull request (the project has version control), or
   done in place in the project's folder (it has none).
2. Look at the change:
   - **A commit:** `git show <sha>` or `git diff <main-branch>...<sha>` in your worktree; for a pull request,
     `gh pr diff <number>` and its checks.
   - **Done in place:** list what the author's run changed with `{{command}} history --run <run>`, and see each file's
     change with `{{command}} history <file> --compare <change>`, the change's number from that list. Read the files
     as they are now in the project's folder.
3. Write your findings, most important first, each with the file and line and how sure you are.
4. Decide your verdict: for each commit, `review <sha> approve` or `review <sha> changes-requested`; for work done
   in place, approve or changes requested, in your report.
5. **Merging,** only with an `approve` verdict on a commit (work done in place has nothing to merge: it's in the
   folder already):
   - The task's owner is you: don't merge; say so.
   - The project's merge rule lets the reviewer merge this change (by its size and what it touches): merge exactly
     the approved commit, `{{command}} merge <task> --commit <sha>`. Checks still running: it says so and merges
     nothing; report what it waits for.
   - It doesn't: raise it to your owner, `{{command}} request you "Merge the commit <sha> of task <task>? I approved
     it: <why>"`.
6. Hand in your report with your verdicts: for commits as outputs, `{{command}} report --status done --summary
   "<findings>" --outputs "review <sha> approve" --unsure none --next "<merged, or who merges>"`; for work done in
   place, the verdict and findings in `SUMMARY`, and in `NEXT` what the author should change, if anything (undoing a
   file is your owner's, with `{{command}} history --run <run> --undo <file>`).
