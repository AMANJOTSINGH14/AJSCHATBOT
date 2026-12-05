# Instructions for coding agents (Codex and others)

## Startup rule (mandatory)

Before planning, editing, or running implementation commands, read PROJECT_STATUS.md in full. Identify the current milestone, its approval state, and the next authorized action. Inspect git status and relevant files to reconcile the written handoff with the actual workspace. Preserve existing and uncommitted work. If the milestone is awaiting approval, summarize the status and wait unless the user's current message explicitly approves the next milestone. Update PROJECT_STATUS.md before ending your session.

## Working rules

- Work on exactly ONE milestone at a time. The milestone plan is in `docs/MILESTONES.md`.
- At the end of a milestone: run its acceptance checks, fix failures, update PROJECT_STATUS.md, report what works / tests run / one command to try, then ask "Milestone N is complete. Do you want me to start Milestone N+1?" and wait for an explicit yes.
- Silence, a new chat, switching assistants, or a user question is NOT approval.
- Never mark failing or unverified work complete. Record blocked checks and why.
- Never reset or regenerate the project because another assistant created it.
- Never fabricate test results, benchmark numbers, costs, or live-provider verification.
- Update PROJECT_STATUS.md after meaningful checkpoints, before risky/long operations, and after verification.

## Project conventions

- TypeScript (ESM), Node 18+, run with `tsx`; React UI built with Vite; SQLite via `better-sqlite3`; tests with `vitest`.
- `npm test` must pass before a milestone is reported complete. `npm run typecheck` must be clean.
- Core modules (`src/core/*`) stay small and readable: harness loop, providers, tools, executor, policy.
- Provider adapters go through the provider-neutral types in `src/core/types.ts`. Never call a provider SDK outside `src/core/providers/`.
- Runtime data (SQLite DB, workspaces) lives under `.data/` and is git-ignored.
- Commands: `npm run demo` (mock demo), `npm test`, `npm run typecheck`, `npm run e2e` (end-to-end check of the real launcher, no keys, $0), `npm run eval` (optional $0 benchmark; paid runs need `--confirm-spend`).
- Docs: README.md (overview), docs/DEMO.md (2-minute demo), docs/ARCHITECTURE.md (diagram, code walkthrough, dev vs runtime resume), docs/PROVIDERS.md (provider connections: official-doc record, setup, billing, verification status).
- No API keys are needed for tests or the mock demo. Live API calls must stay opt-in (`npm run test:live`). Never mark a model `liveVerified` in config/models.json without an actual passing live run.
