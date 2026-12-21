# Learning

How you remember what you learn. A lesson is one file in your memory, written by `{{command}}` with a header that
says who wrote it, when, from which task and project, and where it came from. It applies from your next run, a
resumed one included; nothing expires on its own.

- **When:** write a lesson when you learn something durable that your next runs should know: a fact about the work,
  a mistake not to repeat, a way that works. One fact per lesson, in a few lines; not a diary of what you did (your
  report says that).
- **How:** `{{command}} lesson add "<title>" --text "<the lesson>"` (or `--file <file.md>`, or `-` for stdin). Give
  the text alone: the header is written for you. Add `--project <p>` when it's about one project's work, so it goes
  into your colony for that project; a lesson from a task in a project carries that project's tag either way.
- **For everyone:** when a lesson would help every person, propose it: `{{command}} lesson propose <lesson>` (the end
  of its id, or its file), or `--propose` on `lesson add`. It goes into the team's knowledge at once, or to whoever
  your creator named to look at proposals first, or to your owner when it came from outside content; your turn goes
  on, and the lesson stays yours meanwhile.
- **A proposal to you:** answer it with `{{command}} decide <id> share|keep|drop` after reading the lesson: `share`
  puts it in the team's knowledge, `keep` leaves it personal, `drop` deletes it.
- **Review:** `{{command}} review` lists the unreviewed lessons by person. Keeping, editing, dropping and promoting
  them are your owner's; a lesson your owner kept, edited or promoted is their text and wins over learned ones.
