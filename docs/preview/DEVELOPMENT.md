# Developing Abralo

This page is for people who want to build Abralo from source, change it or check how it works. To use Abralo, start with the [README](../../README.md) and [Getting started](START-HERE.md).

## How it works

Abralo is a local web app: a Node.js service with a SQLite database serves a React interface to your browser on `http://127.0.0.1:4317`.

```
apps/service       Fastify service: API, supervisor, agent adapters, connections, SQLite store
apps/web           React + Vite interface
packages/contracts Shared types and activity helpers
packages/host      Platform helpers: data directory, process launch, executables
scripts/           Packaging, installers, launcher, maintenance and end-to-end checks
tests/             Vitest suite
```

The supervisor runs each employee's turns through an adapter for its engine (`apps/service/src/adapters`). Agents reach Abralo's own tools (team, memory, connections, browser) through an in-process MCP server. Outside actions are recorded as durable approvals before anything runs.

Each release archive bundles its own Node.js runtime, Chromium and the agent CLIs. No administrator rights, Docker or Electron are needed. Builds are not yet code-signed; verify downloads against `SHA256SUMS` in the release.

## Build and run

Requirements: Node.js 24.16+ (24.x) and pnpm 10.33.4.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm build        # type check, web bundle and service
pnpm test         # Vitest suite
pnpm start        # serve the built app on http://127.0.0.1:4317
```

For development, run `pnpm dev` (service from source, restarts on change) and `pnpm web` (Vite on port 5178, proxying `/api`). Use `WORKSPACE_DATA_DIR` to keep development data separate from a real workspace.

Package for the current platform with `pnpm package release/abralo-<target>`, then check it with `node scripts/verify-package.mjs release/abralo-<target>`. End-to-end checks in `scripts/` cover onboarding recovery, the launcher lifecycle and installation. Scripts that make real provider calls (`image-smoke.ts`, `live-smoke.ts`) use the signed-in account's allowance; run them only deliberately.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `WORKSPACE_DATA_DIR` | see below | Where the workspace database, vault and files live |
| `WORKSPACE_PORT` | `4317` | Local port |
| `WORKSPACE_HOST` | `127.0.0.1` | Bind address. Anything else requires `WORKSPACE_PUBLIC_URL` |
| `WORKSPACE_PUBLIC_URL` | unset | The `https://` address of an authenticated reverse proxy, for remote access |

Default data directory: `%LOCALAPPDATA%\AgentWorkspace` on Windows, `~/Library/Application Support/AgentWorkspace` on macOS, `$XDG_DATA_HOME/AgentWorkspace` (or `~/.local/share/AgentWorkspace`) on Linux. Program files and data are kept separate; reinstalling keeps your workspace. Never put a live database in a synced folder such as OneDrive or Dropbox.

## Security model

- **Local by default.** The service listens on loopback only and refuses requests whose `Host` is not the local machine (DNS-rebinding protection) or whose `Origin` is foreign. Every state-changing request needs a custom header, and the session cookie is `HttpOnly` and `SameSite=Strict`. Remote access requires HTTPS behind your own authenticated proxy.
- **Your accounts stay yours.** Agents sign in through their own CLIs; credentials never pass through chat. Connection secrets go to an AES-256-GCM vault whose key is protected by DPAPI on Windows and kept in a user-only file on macOS and Linux.
- **Approvals before action.** External changes wait for an explicit decision, and an approved action runs exactly the saved arguments once.
- **No telemetry.** Abralo sends nothing to us. Model requests go to the agent provider you chose; connections talk only to the services you connect. The one exception is yours to make: if you choose to leave your email in **Talk to the founder**, the service (not the browser) sends that email and anything you wrote with it to abralo.com, and nothing else. Chris uses it only to reply to you; email chris@abralo.com any time to have it deleted.
- **Dependencies** are pinned and audited in CI (`pnpm audit`).
- **Safe with your work.** Git tasks run in their own worktree, agents get an isolated browser per run, and desktop control (Windows) needs a time-limited permission you can revoke. Worktrees keep edits separate; they are not a security boundary.

Report vulnerabilities privately as described in [SECURITY.md](../../SECURITY.md). [Access and privacy](ACCESS-AND-PRIVACY.md) describes what agents can reach.
