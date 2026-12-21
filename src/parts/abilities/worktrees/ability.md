# Worktrees

When your task is in a project whose folder is a git repository, you work in a **worktree** of it that {{product}}
made for your task: your working folder. It's on your task's own branch, `{{command}}/<your name>/<task>`, made from
the project's main branch. Your prompt says which folder, branch and base commit.

- **Stay in it.** Never change the project's own checkout (the folder `{{command}} status` lists as the project's
  path): it's your owner's. Other tasks have worktrees of their own; leave them alone.
- **Commit your work** on your branch with clear messages. Don't rewrite or push other branches, and don't move the
  main branch: merging is done by the merge ability, never by hand.
- **Hand it in** with the commit: for a project with no remote, report `commit <branch> <sha>` as an output, e.g.
  `commit {{command}}/ana/1a2b3c4d 9f8e7d6c…`, the sha being your branch's head (`git rev-parse HEAD`). With a remote
  and the pull-request ability, push your branch and report the pull request instead.
- **Uncommitted changes stay with the worktree.** A later run of the same task (a retry, an answer to your request)
  works in the same worktree and finds them. A task whose assigner hands your worktree to it (`on:<task>`) gets them
  too, so leave nothing in it that you wouldn't want the next one to see.
- **Your own reused worktree** (`mine`) serves one task of yours at a time: commit or hand over before the next one
  starts, or it can't start.
- Long paths are on for git in your runs; if a tool still fails on a deep path, say so in your report.
- The worktree is removed when your task is final; its branch stays in the repository.
