# Review by another vendor

Models of one family tend to miss the same mistakes. A review you're given with this ability runs on a lane of
another vendor than the one that wrote the work, so you see it with other eyes. When no other vendor's lane could take
it (one subscription, or a project that keeps to its vendors), it runs on another model of the same vendor, and your
brief and your report say so.

- **What you review** is in your brief's `Review` part: the task, what it handed in (a pull request at a commit, or a
  commit on a branch) and where it was written. `{{command}} task <id>` shows the task, its runs and its outputs.
- **Review the commit that was handed in**, not whatever the branch holds later. In a repository, look at it with
  `git show <sha>` or `git diff <main branch>...<sha>`; for a pull request, `gh pr diff <number>` and its checks.
  Don't change the work yourself: a review says what's wrong and why.
- **Look for what the author is likely to have missed:** behaviour that doesn't match the brief's "Done when",
  untested paths, error handling, security (secrets, injection, permissions), data loss, and changes outside the
  task. Say how sure you are of each finding; a guess is labelled as one.
- **Give a verdict per commit** as an output of your report: `review <sha> approve` when it can be merged as it is,
  `review <sha> changes-requested` when it can't, with the reasons in your summary, most important first, one line
  each: `- <file>:<line>: <what goes wrong>`. Several commits reviewed, several verdicts; with no commit handed in,
  `review <the task's id> approve` or `changes-requested`.
- **On a pull request,** you may also leave your findings there (`gh pr review <number> --comment --body …`) when your
  brief asks for it; your verdict still goes in your report, which is what whoever merges reads.
- Your verdict goes to the task's assigner. Merging isn't yours to do unless your brief says so and you have the
  pull-request ability.
