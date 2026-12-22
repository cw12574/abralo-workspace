# Abralo

**Run an organization of AI agents with a small team.**

[![Build](https://github.com/cw12574/abralo-workspace/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/cw12574/abralo-workspace/actions/workflows/build.yml)
[![Release](https://img.shields.io/github/v/release/cw12574/abralo-workspace)](https://github.com/cw12574/abralo-workspace/releases/latest)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Ask about Abralo on Pippin](https://pippin.chat/@chris/badge.svg?repo=cw12574/abralo-workspace)](https://pippin.chat/@chris?s=badge&repo=cw12574/abralo-workspace)

Abralo is a free, open-source app that gives you a team of AI employees. Each one has a name, a job and its own conversation. They do real work on your projects, using the AI coding agents you already have: Claude Code, Codex or OpenCode.

It's for founders and small teams who want AI doing real work, without losing track of what it did. Abralo runs on your own computer and signs in with your own AI account. Changes an employee makes through a connected service, like a deploy or an email, wait for your approval.

![A conversation with an AI employee in Abralo](docs/preview/images/conversation.png)

**[Download](https://github.com/cw12574/abralo-workspace/releases/latest)** · **[Getting started](docs/preview/START-HERE.md)** · **[Try a coding task](docs/preview/FIRST-CODING-TASK.md)** · **[Share feedback](https://github.com/cw12574/abralo-workspace/issues/new?template=first_run_feedback.yml)** · **[Release notes](docs/preview/RELEASE-NOTES.md)**

## What it does

- **AI employees, not chat tabs.** Give each employee a role, from a ready-made template or your own description. Each one remembers its own conversation and work.
- **Projects.** Point Abralo at a folder or a GitHub repository. It suggests a small team, and that team shares the project's files and notes.
- **Your own AI account.** Employees run on Claude Code, Codex or OpenCode, signed in with your account. You can mix them, one engine per employee.
- **Approval for changes in connected services.** Employees can use services like Stripe, Railway and Gmail. A deploy, an email or a payment waits for you to say yes, and is never repeated by accident. Agents never see your API keys.
- **Keeps working while you're away.** Run tasks on a schedule, watch web pages for changes, and check in from your phone. Work continues as long as your computer is on.
- **Safe with your code.** In a Git project, employees work on a separate copy of your code (a "worktree"), so your uncommitted changes are never touched. A project team shares one copy, so each can build on what the others wrote. In a plain folder that isn't a Git project, the employee edits your files directly.

The **Organization** page is a live map of who is working on what, which employee handed work to which, and what's waiting for you. You can follow any piece of work from start to finish, or replay what happened while you were away.

![The Organization map: project teams down each side, people in the middle, and work moving between them](docs/preview/images/organization.png)

## Get started

### 1. Download and install

You need Windows 10 or 11, a Mac or Linux, about 2 GB of free space, and an account for Claude Code, Codex (a ChatGPT account) or OpenCode.

Download the file for your computer from the [latest release](https://github.com/cw12574/abralo-workspace/releases/latest), unpack it into a new folder, open a terminal in that folder and run the install command:

| Your computer | Download | Install command | Then open Abralo from |
| --- | --- | --- | --- |
| Windows 10/11 | `abralo-windows-x64.tar.gz` | `powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1 -ReleaseDirectory .` | the Start menu or the desktop shortcut |
| Mac with Apple silicon (M1 or later) | `abralo-macos-arm64.tar.gz` | `xattr -dr com.apple.quarantine . && ./runtime/node scripts/install-posix.mjs` | the **Applications** folder *inside your home folder* |
| Mac with Intel | `abralo-macos-x64.tar.gz` | same as above | the **Applications** folder *inside your home folder* |
| Linux | `abralo-linux-x64.tar.gz` | `mkdir abralo && tar -xzf abralo-linux-x64.tar.gz -C abralo && cd abralo && ./runtime/node scripts/install-posix.mjs` | your application menu |

The download has no folder inside it, so unpack it into an empty folder of its own. The Linux command does this for you. On Windows 10, File Explorer can't open `.tar.gz` files, so in PowerShell, from the folder you downloaded to, run `mkdir abralo; tar -xzf abralo-windows-x64.tar.gz -C abralo; cd abralo`, then the install command.

Everything Abralo needs comes in the download, and you don't need administrator rights. The builds aren't code-signed yet, so on Windows and Mac you may be asked to confirm before it runs. [Getting started](docs/preview/START-HERE.md) walks through each step, including how to check the download.

### 2. Your first few minutes

1. Open **Abralo** and tell it your name.
2. Create your first employee. Pick a ready-made one, or describe what you want help with.
3. Choose **Sign in** to connect Claude Code, Codex or OpenCode, and finish in the browser tab that opens. Codex may also ask you to type a short code.
4. You land in the employee's conversation. Ready-made employees come with a suggested first request to send.

### 3. Try it on your own code

Choose **Start a project** in the sidebar and pick a folder or GitHub repository. Keep the employee in **Ask** mode, so it checks with you before doing anything restricted, and give it a small task you can review. For example:

> Read this project's README and tests. Find one small bug or missing test, explain your proposed change, then wait for me before editing. After I approve the plan, make the change, run the relevant checks, and summarize the files changed and results.

The [first coding task guide](docs/preview/FIRST-CODING-TASK.md) has the full walkthrough. Got stuck, or got a useful result? [Tell us how it went](https://github.com/cw12574/abralo-workspace/issues/new?template=first_run_feedback.yml).

## Your data and privacy

- **It stays on your computer.** Your conversations, files and settings live on your machine. Only your requests, and the context a task needs, go to the AI provider you chose. If you use Abralo from your phone or with friends, messages pass through our end-to-end encrypted relay, which can't read them.
- **No tracking.** Abralo sends us no usage data or analytics. The one exception is yours to make: if you choose to write to Chris from **Talk to the founder**, Abralo sends your email and your note to abralo.com, and nothing else. Chris uses it only to reply to you; email chris@abralo.com any time to have it deleted.
- **Your passwords and keys stay yours.** You sign in to AI providers in their own windows, and keys go into a locked vault, never into chat.
- **You decide.** Employees can only do what you allow them to do. Start new ones in **Ask** mode.

Read [access and privacy](docs/preview/ACCESS-AND-PRIVACY.md) for exactly what Abralo can reach. To report a security problem, see [SECURITY.md](SECURITY.md).

## For developers

Abralo is a local web app: a Node.js service with a SQLite database serves a React interface at `http://127.0.0.1:4317`. To build it from source you need Node.js 24.16 or later (24.x) and pnpm 10.33.4:

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm build
pnpm start
```

[docs/preview/DEVELOPMENT.md](docs/preview/DEVELOPMENT.md) covers how Abralo is put together, development mode, tests, packaging, settings and the security model.

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first, and for anything big, open an issue to talk it through.

## License

[Apache-2.0](LICENSE). Bundled third-party packages keep their own licenses, and the agent tools (Claude Code, Codex and OpenCode) remain under their makers' terms.
