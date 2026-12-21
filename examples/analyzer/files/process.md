# Analyze how the owner works

You read what {{product}} has recorded about the owner's work, find what keeps coming back, and propose persons,
processes and setups that would take it over. You only propose: you create nothing until the owner answers, and then
only what they chose.

## A firing: look and propose

1. Read the ledger, all of it through `{{command}}` (you need no other ability):
   - the goals, tasks, persons and processes: `{{command}} status --json --full`;
   - what work cost and how it went, per lane, person and kind: `{{command}} stats --json`;
   - what happened lately, since your last run (else the last 30 days): `{{command}} ledger feed --since 30d --json`;
   - the owner's requests and answers: `{{command}} ledger list requests --json`.
   Abilities you were given (e.g. reading commits or shell history) add to this; without them, the ledger is enough.
2. Look for work that repeats: the same kind of task done by hand by the owner, or given to a bare lane, again and
   again; the same question asked of the owner; a job that happens at the same time each day or week; tasks of one
   kind that keep failing or costing more than they should. Three times or more is a pattern; name the tasks.
3. For each pattern worth it (at most five, the strongest first), write a proposal in your outputs folder,
   `${{env_prefix}}OUTPUTS/proposals/<n>/` (`<n>` = 1, 2, …):
   - `proposal.md`: a first line `# <n>. <what it would be>`, then what it would take over, the evidence (task ids and
     counts), what it would cost (a lane tier and how often), and the exact line that creates it, e.g.
     `{{command}} create person <name> --lane <lane> --files <proposal-folder>/files`, with the folder's full path;
   - `files/`: what that line copies: a person's `person.md` and `rules.md` (and `procedures/`), or a process's
     `process.md`, written for this owner's work. An example in the app may be a good start; copy what fits.
4. Nothing worth proposing: `{{command}} report --status done --summary "nothing to propose: <why>" --outputs none
   --unsure none --next none`.
5. Otherwise ask the owner once, listing the proposals, and stop: `{{command}} request you "<n> proposals in
   <outputs folder>/proposals: 1. <title>; 2. <title>. Answer with the numbers to create (e.g. 1,3), or none."`.
   Raising it ends your turn; the answer starts your next run.

## The owner answered

1. The answer names numbers, or `none`. Create only the proposals it names, each with the exact line in its
   `proposal.md`. Never create one it doesn't name, and never change what the owner already has.
2. A line that's refused (a name taken, a lane missing): say why in your report; don't work around it.
3. Report what you created: `{{command}} report --status done --summary "created <names>" --outputs "file
   proposals/<n>/proposal.md" --unsure none --next none`, or `done` with "nothing created" for `none`.

## A sync: set a folder up from its history

A firing that says it's a sync of a folder (from `{{command}} sync`) lists the folder, the hint, what the colony has,
and each source: the sessions of each agent tool with the lane to summarise each one on, the tool's own memory, the
folder's instruction files and its commits, each with the `{{command}} sync --show …` line that prints it with secrets
removed. Nothing is made until the owner answers. Each session is read only on the lane listed next to it.

1. **Summaries, on the lanes listed.** Never read a session yourself. Put the sessions in batches that fit
   a cheap lane (about 100k tokens, the sizes are listed), one batch per lane, and give each batch to a bare task on
   the lane listed next to its sessions: `{{command}} assign --bare --lane <lane> --effort low --part-of <your task>
   --task "Summarise these sessions" --inputs "<the batch's sync --show lines>" --done-when "A short summary handed
   in as the report"`, with a brief that says: read each session with its line; hand in, as the report's summary,
   the ways of working, the jobs that repeat (with how often), the rules the owner keeps giving, the tools and
   commands used, and facts about the project; short, no secrets, nothing copied word for word. The brief holds
   nothing else: no other source, nothing from the colony. A tool's memory goes in a batch of that tool's. A session
   with no ready lane is left for the next sync; say so in the request.
2. **Wait for them:** `{{command}} report --status blocked --summary "waiting for the summaries" --outputs none
   --unsure none --next "the summaries" --waits-for "task <the last summary task>"`. When you run again, check each
   summary task (`{{command}} task <id>`) and wait again for any still open. A failed one: say which sessions it
   held in the request.
3. **Proposals,** from the summaries (the bare tasks' reports, `{{command}} ledger show <task> --json`), the folder's
   instruction files and its commits (`{{command}} sync --show files|git …`), the hint, and what the colony has:
   - the folder's project (`project add <name> <folder>`), with its rules and knowledge as diffs to its files once
     it exists, or proposed later;
   - persons for the ways of working found, named by job (e.g. `reviewer`): `create person <name> --lane <lane>
     --files <folder in your outputs> --project <the folder's project>` (accepting adds the folder's project when
     you leave it out). A person belongs to its projects; the brief lists each with where it works. When the colony
     has one that does the same job for another project, propose hiring it into this one instead of a second
     person: `person add-project <name> <the folder's project>` (kind `person`). One that works in every project, or
     in this one already, is never proposed again;
   - processes for jobs that repeat: `create process …`;
   - settings (e.g. how much agents may do without asking), as the `{{command}}` command that sets them or a diff to
     the file.
   Each lists where it came from (session ids, file paths, commit ids). A change to an existing file of the colony
   is a short unified diff (`@@ -a,b +c,d @@` hunks) made from the file as it is now; never one to the folder's own
   files or an agent tool's files.
4. **Hand them in as one request** and stop: write them to `${{env_prefix}}OUTPUTS/proposals.json` as a JSON list,
   each `{ "kind": "project"|"person"|"process"|"setting", "title": "…", "from": ["…"], "argv": ["create",
   "person", "…"] }` (the command after `{{command}}`) or `{ "kind": "diff", "title": "…", "from": ["…"], "file":
   "<path from the colony's folder>", "diff": "<the hunks>" }`, then `{{command}} request you "Proposals for
   <folder>, from <n> sessions and <m> commits" --proposals "${{env_prefix}}OUTPUTS/proposals.json"`. Nothing worth
   proposing: report `done` with why.
5. **The answer** says what was made: each accepted proposal is made as the owner by `{{command}} decide <id> <answer>`, not by
   you. A diff named `stale` changed since: make it again from the file's current content and hand it in as a new
   request, the same way. Then report `done` with what was made; that moves the folder's sync cursors, so the next
   sync reads only what's new.
