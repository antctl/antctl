# What an agent can use

An agent with a name can get more than a model and rules: a browser, a login to a website, a key, web search and a memory. You give these to the agent, not to its agent tool. When you move the agent from Claude Code to Codex, Antigravity or OpenCode, they come along.

| What | Give it with | What the agent can do then |
|---|---|---|
| A browser | `--ability browser` | open pages, read them, click, type and download |
| A login | `antctl grant <agent> site <site>` | use a website as you, where you logged in once |
| A key | `antctl grant <agent> credential <name>` | use a key or token without seeing it in a file |
| Web search | `--ability web-search` | search the web and read pages |
| A memory | `--ability learning` | write down what it learned, for its next jobs |

The commands below are for you. You can also ask your agent session to make the agent: "Use antctl to make an agent that checks my status page in a browser." Storing a key and logging in stay with you: an agent can't do either.

## A browser

```sh
antctl create person checker --lane claude-code/haiku --ability browser --about "Checks web pages and says what is wrong."
antctl assign checker --task "Open https://example.com in your browser and say what the page is for." --done-when "The summary says what the page is for."
```

Say "in your browser" in the job. Without it, a small model may fetch the page with a command instead, and that has no login.

The browser runs hidden and is antctl's own, never the one you use yourself. An agent without a granted login starts with an empty one. The first use downloads it once.

`--ability browser --ability computer-use` also lets the agent click by what it sees on a screenshot, and save a page as PDF. This is for web pages only, not for other programs on your computer.

## A login to a website

Log in once, in a window that antctl opens:

```sh
antctl browser open example.com
```

Log in there and close the window. Then say which agent may use that login:

```sh
antctl grant checker site example.com
```

Each job works in its own copy of the browser, with only the logins its agent was granted. Here is a real run, on a made-up shop page that has no API and wants a login:

```sh
antctl assign checker --task "Open http://localhost:4180/ in your browser and tell me only what is wrong there." --done-when "The summary names each service that is not OK, or says all is fine."
```

```
SUMMARY: Opened http://localhost:4180/ ("Shop status", logged in as demo). Nightly backup is FAILED: disk full (last run 02:10). Checkout and Emails are OK. No console errors.
```

Then the agent moved from Claude Code to Gemini, with `antctl handoff checker --lane <model>`. It was still logged in and gave the same answer:

```
SUMMARY: Nightly backup is not OK (FAILED: disk full, last run 02:10).
```

- **The site is its name only,** such as `example.com`, not a full address. It covers its subdomains too.
- **When a login has run out,** the agent asks you. `antctl browser open --task <id> <site>` opens that job's browser; log in, close it, and the job goes on.
- **Some sites forget you when the browser closes.** Such a login isn't there for the next job.
- **The first time, the window can close after 30 seconds** with `Timeout 30000ms exceeded`. Run the same command again: then it stays open. This is a fault of 0.16.0, fixed in the next version.
- **Check the site's terms** before an agent uses it as you.

## A key

```sh
antctl create person poster --lane claude-code/haiku --ability credentials --about "Sends notes to the shop."
antctl credential set shop-key --env SHOP_KEY
antctl grant poster credential shop-key
```

The second command asks for the value and doesn't show it. It is kept in your system's credential store: Windows Credential Manager, the macOS Keychain or libsecret on Linux. The jobs of `poster` get it as the variable `SHOP_KEY`; other agents' jobs don't. Without `--env` the variable has the key's own name.

In a real run the agent sent a note to an address that wants a key, and the key was in none of the files antctl wrote:

```
SUMMARY: Posted the note "Stock count is done" as JSON to http://localhost:4180/notes, sending the key from the SHOP_KEY environment variable in the x-shop-key header. The shop answered HTTP 201 with {"saved":true,"id":17}.
```

- **antctl passes the key on; the agent uses it.** antctl has no connection of its own to any service.
- **A step of a flow that is a command gets no key,** only an agent does.
- **An agent that has a key can use it for anything the key allows.** Make a key that can do little, and set a spending limit at the service.

## Web search

```sh
antctl create person finder --lane claude-code/haiku --ability web-search --ability learning --about "Looks things up."
```

It uses the search of its agent tool, and names the pages it relied on.

## A memory

Without `learning`, an agent remembers nothing between jobs. With it, the agent writes short lessons, and reads them in its next job. In a real run, `finder` was asked about Node.js release lines and wrote down that the Node.js website doesn't say which line is "Active LTS", and that the release schedule on GitHub does. Asked again in a new job, it started from that schedule.

`antctl review` shows the lessons nobody has looked at yet, to keep, change or drop.

## Take it back

```sh
antctl revoke checker site example.com
antctl revoke poster credential shop-key
antctl status checker
```

The last one shows what an agent has. A job that is running with it is ended. `antctl person set <name> --ability <ability>` sets the abilities; it replaces the ones it has, so name all of them.

## Good to know

- antctl is not a sandbox. Agents run as your user, so programs you are logged in to are open to them as well. A grant decides what antctl hands over.
- A web page can hold text that tries to give an agent orders. Agents are told not to follow it, but that is an instruction, not a lock. Give an agent that reads the web only the logins and keys its job needs.
- An agent tool you added yourself takes these only when its adapter says so: see `supports` in [Add your own agent tool](guides/add-your-own-agent-tool.md#the-functions).
- Tool servers and skills you already have come along by themselves: [Your own setup](your-own-setup.md).
