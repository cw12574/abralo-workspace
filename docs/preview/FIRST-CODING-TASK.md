# Try Abralo on a coding task

Use a small change in a project you know. This shows the core loop: choose an agent, give it a real task, inspect its work, and decide what to keep.

## 1. Set up one employee

Follow [Getting started](START-HERE.md) to install Abralo and connect Codex, Claude Code or OpenCode with your own account. Create one coding employee, or describe the coding help you want when setup asks.

## 2. Choose a project folder

Choose **Start a project** in the sidebar and pick a local folder or a GitHub repository; Abralo suggests a small team for it, and you can keep just one coding employee. To point an existing employee at a folder instead, use the folder button beside the message box. Use a project with a Git repository if you want Abralo to keep the agent's edits in a separate worktree. A folder choice sets the agent's working context; it does not guarantee that all reads are confined to that folder.

For an initial trial, use a project you know and can safely review. Don't use confidential data or connect external services just to try this workflow.

## 3. Ask for a read-only review first

Send a prompt like:

> Read the README and the relevant tests. Find one small bug or missing test that would be useful to fix. Don't edit files yet. Explain the issue, the files you would change, and how you would check the fix.

This gives you a chance to judge whether the agent understood your project before asking for an edit.

## 4. Make and inspect the change

If the proposal makes sense, ask the agent to implement that specific change and run the relevant project checks. For example:

> Please implement the change we just discussed. Keep it focused, run the relevant checks, and report the exact files changed and their results. Don't commit or push anything.

Review the reply and actual diff before using the result. In Git repositories, Abralo creates a separate worktree from the latest commit, leaves uncommitted changes in the original checkout untouched, and keeps the working copy available for inspection. Abralo does not automatically merge the change into your original branch. A worktree separates edits; it is not a security sandbox.

## What to notice

- Did the agent understand the project from its files and tests?
- Could you see what it changed and which checks passed or failed?
- Did a separate worktree make the experiment easier to review?
- Would you use this workflow again, or invite a teammate to try it?

For a longer guided exercise with three employees working sequentially on one local project, try the [Beacon build and review walkthrough](../../examples/beacon/TRY-IT.md).

Even a short note about whether you got a useful result helps. [Share first-run feedback](https://github.com/cw12574/abralo-workspace/issues/new?template=first_run_feedback.yml) without private project details. If something failed, [report a bug](https://github.com/cw12574/abralo-workspace/issues/new?template=bug_report.yml) with the Abralo version, operating system, last step that worked, and a short reproduction. Review any screenshot or log excerpt before attaching it; never post provider credentials, private conversations, workspace databases, or unredacted logs.
