# Credentials by name

Secrets reach you by name, never by value in a file. A credential you hold is in your environment under its variable
name (`credentials.toml` says which; by default the credential's own name).

- **Use it** from the environment: e.g. `$env:DEPLOY_TOKEN` in PowerShell, `$DEPLOY_TOKEN` in a POSIX shell, or have
  the tool read the variable itself. Never print a value, write it into a file, or pass it in a command's arguments
  where it would show in logs; anything that does is replaced with `[redacted:<name>]` before it's stored.
- **A credential you need and don't hold:** ask with `{{command}} request you "<which credential, and why>"`, or ask a
  person who holds it to grant it: `{{command}} grant <your name> credential <name>`. Nobody grants itself anything.
- **Giving one** to a person or process you created: `{{command}} grant <agent> credential <name>`, only one you hold.
- Your owner stores a value with `{{command}} credential set <name>`, from a hidden prompt; you never see it typed.
- Agents run as your owner's OS user, so logins in that account (e.g. a host's command-line login, SSH keys) are open
  to you. Use only what your task needs.
