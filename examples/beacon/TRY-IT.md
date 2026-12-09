# Build Beacon with three Abralo employees

Use this guided exercise to try task handoffs with separate employee conversations. You will build a local uptime monitor, then have another employee review it. The recorded example used Codex; your output, time and usage will vary. The agents are not expected to reproduce the same bug or byte-identical code.

## Before you start

Install [Abralo](../../docs/preview/START-HERE.md), connect a supported account, and try a first small task using the [first coding task guide](../../docs/preview/FIRST-CODING-TASK.md). This exercise makes real model calls using your account allowance or explicitly selected API billing. There is no fixed cost or completion-time estimate. Stop when you need to; the recorded run is evidence of one outcome, not a quota guarantee.

Use Node 24 to run the resulting project. No package installation is needed for the recorded Beacon implementation. Keep the project and HTTP fixtures local; do not deploy it or monitor a third party's service.

## 1. Make a fresh project

Create a new, empty ordinary folder called `my-beacon` outside this checkout. Copy [BRIEF.md](BRIEF.md) into it. Keep it as an ordinary folder, not a Git checkout: each employee conversation should use this same folder directly. Work one employee at a time so two agents never edit it concurrently. Folder selection sets working context; it is not a security sandbox. Do not put credentials or important files in the exercise folder.

## 2. Ask the backend employee to build it

Create or choose a coding employee. In its settings, select **Ask** permission mode. In its conversation, choose the fresh Beacon folder with the folder button beside the message box. Send:

> Read BRIEF.md. First propose an API.md contract and a backend plan, then wait for my review. Do not browse, install dependencies, deploy or contact outside services. Use only controlled loopback HTTP fixtures for checks.

Review the proposed contract. If it looks right, ask the employee to implement the service, tests and API.md. Ask it to report which checks it actually ran and any unresolved issues. Wait for it to finish before handing off the folder.

## 3. Hand the dashboard to the interface employee

Create an Interface engineer employee, choose the same Beacon folder in its conversation, and send:

> Read BRIEF.md and API.md. Implement the dashboard in public/ only, following the API contract. Do not change the service or tests. Do not browse, install dependencies, deploy or contact outside services. Tell me which checks you actually ran and what remains unverified.

Wait for the interface employee to finish before continuing.

## 4. Get an independent review

Create a Reviewer employee, choose the same Beacon folder in its conversation, and ask it to read BRIEF.md, API.md and the implementation. It should add independent tests and write REVIEW.md without modifying implementation files to make tests pass. Ask it to report failures and limits; don't ask it to manufacture a failure for the demo.

If the reviewer finds a defect, return to the original employee and request a narrow fix that preserves the regression test. Run the checks again and review the final files yourself.

## 5. Run it locally

Inspect `package.json` and the scripts before running anything. For an output that follows the brief, run these commands in the new folder:

```sh
npm test
npm start
```

Open the loopback URL printed by the service. Use a local HTTP fixture you control to create a monitor, trigger an outage and recovery, and inspect the incident history. Ask for help in the conversation if the output differs from the brief. A passing test suite does not establish production readiness.

## What success looks like

- The backend and dashboard follow a written API contract.
- A second employee reviews the implementation independently and records limits.
- You can inspect the source and run the tests locally.
- The local UI can create, check and delete a monitor and show an outage followed by recovery.
- You make the final decision, with unresolved checks recorded.

The [recorded reference implementation](https://github.com/cw12574/abralo-workspace/tree/main/examples/beacon), [exact transcript](https://abralo.com/assets/demo/build-transcript.txt) and [read-only replay](https://abralo.com/replay.html) are available for comparison. The reference passed 17 tests; your independent build may organize its tests differently. Docker remained unverified in the recording. Keep the generated unauthenticated service on loopback; it is not suitable for public hosting.
