# {{PROJECT_NAME}} AI Collaboration Guide

Project maintainers own this file. Pi DevFlow creates it only when missing. Repeated initialization and extension updates preserve existing content. The installed extension supplies general execution rules and role boundaries. Do not copy those rules here.

## Project Purpose

{{PROJECT_DESCRIPTION}}

## Directories and Project-specific Responsibilities

Maintainers describe important directories, module responsibilities and project-specific roles here. Do not duplicate package-owned role policies as project copies.

## Runtime Environment and Command Conventions

{{ENVIRONMENT_CONTEXT}}

## Common Commands
{{DAILY_COMMANDS}}
### AI verification

- Test: `{{TEST_COMMAND}}`
{{AI_COMMANDS}}
Check each command's scope and filters first. Limit formatting and automatic fixes to files in scope. After editing, run applicable lint, type checks and related tests. Fix failures, rerun affected checks and review results before committing. Do not automatically expand to the full repository.

## Project-specific Constraints

- To read or update the cross-project knowledge base, follow `references/global.md` in the user-level `skill-config` unless the project explicitly overrides it. If the guide or its knowledge base rules are missing, use only a confirmed local checkout. Write only reusable cross-project knowledge. Run `git pull --ff-only` in that checkout first and stop the update if it fails. Knowledge base changes may be committed separately in Chinese. `git push` requires explicit user authorization.
- Use `git config user.name CGOSU` and `git config user.email dev@cgosu.com` for this repository.
- Choose the timing and scope of Chinese-language commits. Commit a coherent, independently reviewable and revertible change once its applicable checks pass; neither subtask boundaries nor workflow completion dictate when to commit. Before delivery, confirm that all intended changes are committed. Include only changes clearly attributable to the task. Pause and explain if existing or staged changes cannot be safely separated; do not create an empty commit when nothing changed. Follow any explicit user or project override. `git push` requires explicit user authorization.
- For JS/TS projects without a specified package manager or established toolchain, default to pnpm. Use the corresponding pnpm commands for dependency installation, scripts, and tool execution.
- For existing projects, first check `package.json`'s `packageManager`, lockfiles, and project commands. Resolve conflicting conventions before proceeding; do not migrate or mix package managers without authorization.
- In pnpm projects, do not introduce another package manager's lockfile, such as `package-lock.json`, `npm-shrinkwrap.json`, or `yarn.lock`.
- If pnpm is unavailable, check the environment and executable entry point instead of silently falling back to npm/npx.

Maintainers add other business, API, data, safety and Git/release requirements here, including paths to any local standards.

## Project Memory Locations

Update only when later work will need the information. Put routine completion notes and verification results in the delivery response or commit message; a separate session log entry is not required. Prefer revising or merging existing entries. Maintain each fact in one place and link to that source when needed.

- `docs/current-state.md`: necessary current facts and unfinished work, without an update history.
- `docs/decisions.md`: consequential choices and rationale that affect future implementation.
- `docs/session-log.md`: investigation or verification evidence that later work will need and that is difficult to reconstruct.
- `docs/pitfalls.md`: non-obvious, recurring issues with useful prevention guidance.

## Plugin Policy Source

Pi DevFlow supplies common rules and the current role profile at the start of each turn. Run `/reload` after updating the extension to load the new rules. Existing project files and history are neither migrated nor deleted. General guidance must respect explicit project constraints.
