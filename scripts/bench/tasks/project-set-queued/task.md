# Task: `project set` refuses while a task of the project is queued

In this repository (the antctl CLI), `antctl project set <name> --path <folder>` gives a project another folder. Today
it is refused only while a task of the project is **running**. A task that is still **queued** (or waiting in any other
state that isn't finished) would then start in the new folder, though it was assigned for the old one.

Change it so that `project set` is refused while the project has any task that isn't finished (any state other than
`done`, `failed`, `dropped` and `cancelled`), the same way `project remove` already refuses:

- The refusal exits non-zero and its message names each such task by its short id (the last 8 characters of its id)
  and says to finish or stop them first.
- When every task of the project is finished, `project set` works as before.

Keep the change small and in the style of the surrounding code. Don't change `project remove`. You may add or update
tests. Don't run the whole test suite (it takes over ten minutes); run only the tests you touch.
