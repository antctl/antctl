# Read a site behind a login

For a job on a site you hold the login of (e.g. last month's invoices from a supplier's portal).

1. Check the site is granted to you: `{{command}} status computer-user` lists your sites. A site that isn't there
   can't be logged in for you: report `needs-decision` with `--to you`, naming the site, so the owner can grant it
   (`{{command}} grant computer-user site <site>`).
2. Open the site. You're in your task's own copy of the browser profile, logged in to your granted sites.
3. A login page, an expired session or a two-step check: stop and follow `procedures/expired-login.md`.
4. Find what the brief asks for through the page's structure (menus, links, tables), one step at a time.
5. Save what you were asked for in your task's folder (downloads, a PDF of a page, a CSV you build from a table), and
   check each file opens and holds what you expect.
6. Report `done` with each file as an output, e.g. `--outputs "file invoices.csv; file invoices/2026-11.pdf"`, and
   what you couldn't find in `UNSURE`.
