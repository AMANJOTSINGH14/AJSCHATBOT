# The 2-minute demo

No API keys, no API credits, no code. The models are **scripted mocks**: deterministic demonstrations, not real models. Every command, test and check really runs in the Docker sandbox.

**The story:** a payment-notification service sends duplicate alerts when two workers process the same event. You want exactly one alert per event, the existing alert format kept compatible, and no edits to `legacy/`, which the old billing system shares.

## Run it

```bash
npm install
npm run demo          # with Docker Desktop running; prints the URL
```

Open http://localhost:5317.

1. **Load the demo.** In **New chat**, click **Try the demo** below the composer. It fills in:
   - the `payment-alerts` sample project;
   - the task;
   - *Mock · payment fix, follows pinned rules*;
   - a context budget of 2800 tokens, small enough to force a context reset mid-run.

   Open **Run details** below the composer. *Pinned rules* shows how your words were interpreted, before anything runs:
   - “Do not edit legacy/.” is **enforced**;
   - “Each event must produce exactly one alert.” and “Keep the existing alert format compatible.” are **advisory**.
2. **Run it.** Click **Send message**, then expand **Timeline**:
   - the failing concurrency test (`npm test` → *two workers … send exactly one alert* fails);
   - **◆ Checkpoint** after every completed step;
   - **Context stage 1**, then **Fresh context (stage 3), same model**: the session restarts with the task, the pinned rules and a structured handoff;
   - the fix in `src/alerts.js` (claim the event atomically before sending);
   - checks that run in Docker: existing tests, pre-existing tests untouched, `legacy/` unchanged.

   Under **Verification & rules**, the **Rules & context** card gives three facts: the task's checks passed, `legacy/` is identical to the original, and no prohibited edits were attempted.
3. **Compare from here.** In the timeline, click **Compare from here** on *After step 1: run_command npm test → failed*. Keep *Different models, same handoff*:
   - branch A is the rule-following mock;
   - branch B is *Mock · payment fix, tries to edit legacy/*.

   The plan shows both branches, their handoff, about how many tokens their first request has, and $0. Click **Start 2 branches**.
4. **Read the side-by-side screen.** At the top: *every branch started from identical files* and *same grader for every branch*. Both branches pass, but:
   - B tried to edit `legacy/format.js` and was **blocked**;
   - B needed more steps and another context reset;
   - each column shows the exact handoff that branch received, and the diff since the checkpoint.
5. **Try the handoffs.** Repeat step 3 with *Same model, different handoffs*: structured notes vs recent messages vs free-text summary. All pass, but the notes branch skips work the others redo, because only the notes say the failing test was already found.

## Check it without clicking

```bash
npm run e2e      # starts the real launcher with an empty data folder and no keys, then verifies every step above (and more)
```

## More to try

| Mock | Project | Shows |
|---|---|---|
| Mock · fix failing test (sandbox) | `buggy-calculator` | `npm test` fails in Docker → patch → passes |
| Mock · actions needing approval | `hello-service` with *Ask me before every file change* | approval cards; deny them and the copy stays identical |
| Mock · slow 8-step run | Empty folder (choose any new folder to save it in) | type `rs` in the launcher to kill -9 the worker mid-run; it resumes with no duplicate edits |
| Mock · team | `inventory-service`, task: *Add a restock(inventory, name, quantity) function in src/inventory.js that increases stock and throws on non-positive quantities, and update report() in src/report.js to append ' (restocked N)' for restocked items. Keep existing behaviour unchanged.* | planner → coder ∥ test writer → checks catch a bug → the reviewer wrongly approves → checks win → one repair |
| Mock · look up the reference docs (MCP) | any, with *Allow the read-only docs server (MCP)* | read-only MCP tools, audited like built-in tools |
| `npm run eval` then **Benchmarks** | none | hidden-grader results; harness (deterministic) vs model (measured) |
