# An identity for agents on the remote host

By default agents reach the host with your own login, so a pull request a coder opens is yours, and you can't
approve your own pull request there. An identity of their own fixes that, and keeps their work apart from yours.

1. Make an account (or an app) for agents on the host, with write access to the repositories they work on and no
   admin rights: one for the coder and, when reviews must be approvals on the host, one for the reviewer.
2. Store each token as a credential, typed at a hidden prompt in your own terminal, under the variable the host's
   command-line tool reads (`GH_TOKEN` for GitHub's): `{{command}} credential set host-coder --env GH_TOKEN`.
3. Give it to the person: `{{command}} grant coder credential host-coder`. Its runs get the token under that variable
   and nobody else's do; `{{command}} revoke coder credential host-coder` takes it back and ends the runs holding it.
4. The coder's pull requests are now authored by its own account, so the reviewer (or you) can approve them on the
   host.
