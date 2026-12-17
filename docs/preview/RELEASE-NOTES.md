# Abralo 1.1.3

## New
- **A project's team shares one folder.** A project started from scratch now gets its own folder in your Projects folder, shown before you create it, and every employee on the team works there. In a Git project the team shares one working copy on its own branch, so the Engineer can read what the Designer just wrote. Your own folder and uncommitted changes are still left alone, and invited teammates' tasks in a Git project keep a separate copy.
- **Projects you already started from scratch** get a folder the first time you open this version, with copies of what their employees had written. The originals are kept.

## Fixed
- **Work handed to another employee comes back.** The result now returns to whoever asked even if you messaged them in the meantime, or if the helper was interrupted and you asked it to carry on. The employee then continues with the next step without being prompted. If you pressed Stop on the task that asked, the result waits in the conversation instead of starting work again.
- **Employees can hand work back** to someone who already helped with the same request. One request can be handed on at most 24 times, and then the employee checks with you.
- **Asking for news gets a real answer.** Employees can now look up whether handed-out work is waiting, under way, stopped or back.
- **Signing in to services that show their tools to anyone**, such as Product Hunt, now opens the sign-in page instead of saying a sign-in had expired. A rejected API key asks for a new key.
- **Abralo on a Mac could stop** when a network connection was cut off just as it opened. This was a fault in Node.js, which Abralo is built on, and is fixed in the version now included.

## Updated
- Node.js 24.24.0, with its latest security fixes, and Fastify 5.12.10.

# Abralo 1.1.2

## Fixed
- **Saved API keys work on every install.** On about 1 in 256 installs that had saved a key, Abralo made a security certificate that tools couldn't read. An agent's tool would time out when it used the key, and Abralo itself could stop. Abralo now always makes valid certificates, and replaces a faulty one by itself the first time saved keys are used after you update. Your saved keys are kept, and there is nothing you need to do.
- **The Organization screen recovers by itself.** If it couldn't load the first time, it could stay blank for up to a minute. It now tries again straight away.
- **Step numbers on the organization map** no longer cover each other, or people's and employees' names, when you follow one piece of work.

# Abralo 1.1.1

## New
- **Invite a teammate.** Choose **+ Invite a teammate** in the sidebar, type their name and send them the link. They open it in any browser, with nothing to install and no account to make. They can message you and work with the employees you share, in their own conversations, which you can read. Approvals still come to you, and you can remove a teammate or one of their devices at any time. Your computer needs to be on and running Abralo for them to connect.
- **Talk to the founder.** After an employee's first reply, a small card lets you write to Chris, who built Abralo. It's optional: nothing is sent unless you press Send, and then only your email and your note. Close the card and it won't come back; you can still write from Settings → General.

## Fixed
- **Waiting labels on the organization map** no longer cover people's names, team cards or each other on smaller windows and phones.
- **Installing an update while Abralo is running now works.** Before, the new version quietly refused to start because the old one was still running in the background, so opening Abralo did nothing and the browser kept showing the old version. Installing now switches the running Abralo to the new version straight away, keeping your workspace and sign-in. Any task running at that moment is marked interrupted, as after a restart.

# Abralo 1.1.0

## New
- **Organization.** A new page at the top of the sidebar shows your whole organization in one place: what is waiting on you, what finished while you were away, work handed between employees, and what each team is doing now.
- **A live map of how work moves.** Project teams sit down each side, people in the middle, and work flies between them as it happens. Captions say in words what just happened, waiting shows as a dashed line to the person needed, and the more two have worked together today, the darker the line between them.
- **Follow one piece of work** across every hand-off, from a caption, the map, a hand-off row, or the "Show on map" chip on any brief or result in a conversation.
- **Catch up** replays everything since your last visit in about ten seconds, then sums it up. **Everyone / Teams** folds each team into one card for large organizations.
- **Project pages** show a small map of their own team with its latest captions.
- **Hand work to anyone.** Employees in a project can now hand work to any employee by default, not only their own project's.
- **Try a real coding task.** A new [first coding task guide](FIRST-CODING-TASK.md) takes you from install to a first reviewed change, and a short feedback form tells us how it went.

## Updated
- Bundled agent tools: Claude Agent SDK 0.3.346, Codex 0.177.4 and OpenCode 1.19.6.
- Visible text now uses American spelling throughout.

## Fixed
- Abralo shuts down promptly. Connections left open by an agent, or still answering when shutdown starts, no longer keep it waiting for over a minute.

# Abralo 1.0.3

## New
- **Projects.** Start a project from a folder or a GitHub repository, and Abralo suggests a small team for it. The project's agents share its folder and notes, and appear together in the sidebar under the project.
- **Drag employees into projects.** Drag an employee onto a project in the sidebar to move them in, from one project to another, or onto Employees to take them out. "Move to…" in an employee's menu does the same.
- **Adding employees is quick again.** The "+" next to Employees is always visible. A project's "+" adds an employee straight to that project.
- **One-screen setup.** New workspaces see a project and everyday helpers offered together on a single screen.

Existing employees aren't moved into any project when you upgrade. They stay under Employees until you move them.

## Fixed
- **Faster, steadier start after you sign in.** Abralo unlocks its saved keys once instead of several times, sets up phone and friend links after it is already open, and never runs two copies at once. The launcher waits for a slow start instead of reporting that Abralo could not open.
- **An agent that never starts no longer looks busy for ever.** After 3 minutes with no sign of life, the task stops with a note, and messages you sent meanwhile go out. A task Abralo has lost track of is released within a minute. Stop always ends a task, even if the agent doesn't respond.
- **Jump to latest** has a new design and responds to the first tap on phones.
- A declined connection request stays where it happened in the conversation instead of following you above the message box.
- Long conversations open faster, and more of them are kept ready on your device.

# Abralo 1.0.2

## Simpler
- **Start with one employee.** Setup asks your name, then helps you create your first employee from a ready-made template or your own description, then connects it. Its suggested request waits in the message box.
- **Fewer moving parts.** Goals, the morning briefing, the Chief of Staff role, work cards, team progress and agent-proposed employees are gone. Ask an employee directly, and add employees yourself. On upgrade their data is deleted; your conversations and employees are kept, and an existing Chief of Staff stays as an ordinary employee.

## New
- **Use Abralo from your phone.** Scan a QR code to reach your workspace from your phone through an end-to-end encrypted connection. Phone alerts wait until you step away from your computer, and the computer stays awake while agents are working.
- **Dictation.** Speak instead of typing in the message box.
- **Your sidebar order is saved** with the workspace, so every device shows the same list.

## Fixed
- On phones, the message box no longer runs off the edge while an agent is working: Stop takes Send's place, and Send returns when you start typing.
- Expanded agent steps stay open when the window resizes or you scroll away and back.
- Clicking the conversation you're already in goes to the latest message.

# Abralo 1.0.1

## New
- **Friends.** Invite a friend who uses Abralo with one link. Message each other, and share an agent they can ask for help. Your agent works on your computer, in a separate folder, and you approve each request (or choose Always allow). Messages go through an end-to-end encrypted relay that can't read them.
- **Your agents' own browser.** Agents browse in the background without taking over your screen, and keep your sign-ins between tasks. When a site needs signing in, you do it once in a normal browser window; agents never type passwords. Watch the agent's page live in the conversation, and see the exact values before any form is submitted.
- **API keys agents never see.** When a tool needs a key, you paste it into a card, never into chat. Agents get a placeholder, and Abralo adds the real key only to requests for that key's own sites. Keys are listed under Connections, with Remove.
- **Say "Not now"** to a connection request, block a service you never want to use, and undo either.
- **Messages reach agents mid-task**, and agents ask their questions in the conversation.
- **Expired sign-ins reconnect** without losing the task. Tables in replies, and Mark as unread.

## Fixed
- An agent that kept working after its reply (for example, waiting on a background command, or after a usage-limit restart) was shown as finished, so a new message could start a second copy of it. Tasks now end only when the agent is really idle, and a message to a still-running agent joins its task.
- The desktop tool now acts only on the window an agent names, and never on Abralo's own window.
- Windows notifications stay on after you add a friend.

# Abralo 1.0.0

The first full release of Abralo: an open-source workspace where you and a team of AI employees work towards lasting goals, on your own computer.

## What's in 1.0

- **Your AI team.** Employees with names, roles and their own conversations, organized by a Chief of Staff who hands out work.
- **Lasting goals.** Each goal has a lead, a success check and a next step. Work continues across sessions, and a goal only closes after an independent review against its success check.
- **Morning briefing.** Talk or type with your Chief of Staff to review what moved and agree the day's goals.
- **Clearer conversations.** Agent steps sit quietly under the text, with plain labels such as "Edited connections.ts" or "Ran the test suite".
- **Connections with approvals.** Connect Stripe, Railway and Gmail; any outside change waits for your approval and is never blindly repeated.
- **Three agent engines.** Claude Code, Codex and OpenCode, signed in with your own account.
- **Rooms removed.** Conversations are now direct with each employee, which keeps the workspace simpler.

## Fixed since 0.2.0

- New users are asked to sign in to Claude Code instead of seeing "Could not check Claude Code on this host".
- Finishing sign-in during setup now unlocks **Continue**; previously the account showed as connected but setup stayed blocked.
- Reloading the page during setup keeps your progress, and a resolved connection error no longer stays on screen.
- Clear messages when Abralo's local service can't be reached, a session has expired or a provider takes too long, and an expired Claude sign-in says so plainly.
- A replaced OpenCode server is always stopped, so model refreshes no longer accumulate background processes.

## Security

- All dependencies updated to versions without known advisories (`pnpm audit`: no known vulnerabilities), including the MCP SDK, Fastify, Zod and Vite.
- The local service accepts requests only for the local machine's host name, checks the origin of browser requests, requires a custom header on every change and uses `SameSite=Strict` session cookies. The development server's origin is trusted only when running from source.
- Remote access stays off unless you configure HTTPS and a public address.

## Known limitations

- **Unsigned builds.** Windows asks you to confirm the installer script and macOS needs the download quarantine removed; see [Getting started](START-HERE.md). Code signing and notarization are planned.
- **Secrets on macOS and Linux** are encrypted with a key stored in your user-only data folder. Windows protects that key with your Windows account (DPAPI). System keychain support on macOS and Linux is planned.
- **Backups** are local; keep your own off-device copy (see [data durability](DATA-DURABILITY.md)).
- **Upgrading from 0.2.0 or earlier:** install 1.0 over it; your workspace data is kept. Shortcuts are renamed from "Agent Workspace" to "Abralo".

## Platforms and checks

Windows x64, macOS Apple silicon, macOS Intel and Linux x64. Each build runs the dependency audit, type check, full test suite, packaged runtime and browser checks, clean-profile provider probes, the onboarding recovery check, installer and removal, and the launcher lifecycle (sign-in, restart and backup) on its own platform. Download checksums are published as `SHA256SUMS`.
