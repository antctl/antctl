# Security

## Reporting a vulnerability

Please report vulnerabilities privately to **security@antctl.com**. Do not open a public issue for them.

Say what you found, how to reproduce it, and which version of antctl and which agent tool and OS you used. We will look into every report and reply.

## What is in scope

- antctl's own code: the CLI, the background helper and the UI.
- Credentials: antctl stores a credential's value in your OS credential store. A way to leak or misuse one is in scope.
- The ledger and the files antctl writes in `~/.antctl`.
- The package published on npm.

Not in scope: vulnerabilities in the agent tools antctl runs (Claude Code, Codex, Antigravity CLI, OpenCode) or in other dependencies. Report those to their own projects.

## What antctl is not

antctl is not a sandbox. The agents it runs are your agent tools, and they run as your operating system user, with the access that user has. An agent can read and change what you can. The tool levels of a job (`none`, `read`, `edit`, `shell`, `full`) and a person's rules are applied as far as the agent tool allows; some tools can enforce them only in part.

Don't rely on your agent tools' own settings (permission rules, deny rules and hooks, yours or a project's) to protect a file or a command from an agent antctl runs. An agent works without asking, and not every tool takes every part of your setup. What you set up in your tools, hooks included, does run in agents by default; `own_setup` gives them less (see [Your own setup](docs/your-own-setup.md)). At the `full` tool level, the default, that includes the project's: the hooks, helper commands and tool servers a repo has set up start with the job, and nobody is asked first. For a repo you don't trust, use a lower level (`--tools read`) or `--own-setup none`. A rule you add in antctl is an instruction the agent reads, not a lock.

On Linux and macOS, other users of the computer can't open `~/.antctl`: antctl makes it so, or closes it once when an older version left it open. A colony you keep elsewhere, or a folder you named with `ANTCTL_HOME`, keeps the rights you gave it.

While the window of `antctl browser open` is open, other programs on this computer, also those of another user, can reach that browser through a local port that takes no password, and with it the logins in it. On a computer you share, log in only while nobody else uses it, and close the window when you are done.

Run antctl on work and on machines you would let an agent tool work on. Give an agent a credential, a site or a person to run as only when you mean to.

## Supported versions

antctl is at 0.x: fixes go into the next release, and older versions get none.
