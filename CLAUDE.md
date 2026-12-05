# Instructions for Claude Code

## Startup rule (mandatory)

Before planning, editing, or running implementation commands, read PROJECT_STATUS.md in full. Identify the current milestone, its approval state, and the next authorized action. Inspect git status and relevant files to reconcile the written handoff with the actual workspace. Preserve existing and uncommitted work. If the milestone is awaiting approval, summarize the status and wait unless the user's current message explicitly approves the next milestone. Update PROJECT_STATUS.md before ending your session.

## Working rules

- This project is built alternately by Claude Code and ChatGPT/Codex. PROJECT_STATUS.md is the shared source of truth; AGENTS.md holds the same rules for other agents.
- Work on exactly ONE milestone at a time (plan: `docs/MILESTONES.md`). Do not begin the next milestone without the user's explicit approval in their current message.
- At the end of a milestone: run acceptance checks, fix failures, update PROJECT_STATUS.md, report what works / which tests ran / one command to try, then ask "Milestone N is complete. Do you want me to start Milestone N+1?" and stop.
- Never mark failing work complete; record blocked or unverified checks honestly.
- Never fabricate test results, benchmark numbers, costs, or live-provider verification.

## Commands

- Install: `npm install`
- Mock demo (no API keys): `npm run demo` → http://localhost:5317 (starts server + worker; Docker Desktop needed for commands)
- Separate processes: `npm run server`, `npm run worker`
- Tests: `npm test` (live API tests are opt-in: `npm run test:live`, costs money)
- Type check: `npm run typecheck`
- End-to-end check of the real launcher (no keys, $0): `npm run e2e`
- Optional benchmark ($0 mock suite): `npm run eval` (paid runs need `--confirm-spend`)
- Docs: README.md (overview), docs/DEMO.md (2-minute demo), docs/ARCHITECTURE.md (diagram, walkthrough, dev vs runtime resume), docs/PROVIDERS.md (provider connections: official-doc record, setup, billing, verification status)

## Conventions

- TypeScript ESM, Node 18+, `tsx` runtime, Vite + React UI, `better-sqlite3`, `vitest`.
- Keep `src/core/*` readable; provider SDK calls only inside `src/core/providers/`.
- Runtime data lives in `.data/` (git-ignored).
