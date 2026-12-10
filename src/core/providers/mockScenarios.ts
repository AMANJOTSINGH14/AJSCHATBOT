import type { MockContext, MockStep } from "./mock";

// Scripted demo scenarios. Each is labeled as a MOCK demonstration in the UI.
// They react to real tool results, so what you see reflects actual execution.

const lines = (s: string | undefined) => (s ?? "").split("\n").filter(Boolean);
const last = (ctx: MockContext) => ctx.toolCalls[ctx.toolCalls.length - 1];

/**
 * "Just chat" demo model: no API key, no network. It cannot understand anything, so it says
 * so plainly, shows the message it received, and points to where a real model is connected.
 */
export function chatScenario(ctx: MockContext): MockStep {
  const marker = "Current user message:\n";
  const message = (ctx.task.includes(marker) ? ctx.task.slice(ctx.task.lastIndexOf(marker) + marker.length) : ctx.task).trim();
  // Follow-ups carry the earlier conversation in a separate history block (older records: inside the task).
  const earlier = /(\d+) earlier messages?/.exec(ctx.history ?? "")?.[1];
  const turn = (earlier ? Number(earlier) : (ctx.task.match(/"user":/g) ?? []).length) + 1;
  return {
    text: [
      `(Scripted demo chat model, message ${turn} of this chat.) I'm not a real AI model, so I can't actually answer this, but your message reached me:`,
      "",
      `> ${message.split("\n").join("\n> ")}`,
      "",
      "To chat with a real model, connect one in **Settings → Connections & billing** (Groq or Gemini have documented free tiers), then pick it under **Settings → Project & model → Model**.",
    ].join("\n"),
  };
}

/** Explore the project, read one file, write NOTES.md. Works on empty folders too. */
export function exploreScenario(ctx: MockContext): MockStep {
  const prev = last(ctx);
  if (!prev) return { text: "I'll start by listing the files in the workspace.", toolCalls: [{ name: "list_files", args: { path: "." } }] };

  if (prev.name === "list_files") {
    const files = lines(ctx.lastToolResult?.output).filter((f) => f !== "(empty directory)" && !f.endsWith("(symlink)"));
    if (files.length === 0) {
      return {
        text: "The workspace is empty, so I'll start the project with NOTES.md.",
        toolCalls: [{ name: "write_file", args: { path: "NOTES.md", content: notes(ctx.task, [], "(no files yet)") } }],
      };
    }
    const pick = files.find((f) => /readme/i.test(f)) ?? files[0];
    return { text: `The workspace has ${files.length} file(s). Reading ${pick}.`, toolCalls: [{ name: "read_file", args: { path: pick } }] };
  }

  if (prev.name === "read_file") {
    const listing = ctx.toolResults.find((r) => r.name === "list_files");
    const files = lines(listing?.output);
    const reads = ctx.toolCalls.filter((c) => c.name === "read_file");
    const resultOf = (id: string) => ctx.toolResults.find((r) => r.callId === id);
    // An existing NOTES.md is never overwritten: read it, then append with a targeted edit.
    if (files.includes("NOTES.md") && !reads.some((c) => c.args.path === "NOTES.md")) {
      return { text: "NOTES.md already exists; reading it so I only add to it.", toolCalls: [{ name: "read_file", args: { path: "NOTES.md" } }] };
    }
    const firstRead = reads.find((c) => c.args.path !== "NOTES.md") ?? reads[0];
    const firstLine = lines(resultOf(firstRead.id)?.output).find((l) => l.trim()) ?? "(empty)";
    const content = notes(ctx.task, files, firstLine);
    const notesCall = reads.find((c) => c.args.path === "NOTES.md");
    const existing = notesCall ? resultOf(notesCall.id) : undefined;
    if (existing?.ok && existing.output.trim()) {
      return {
        text: "Adding what I found to the end of NOTES.md.",
        toolCalls: [{ name: "edit_file", args: { path: "NOTES.md", old_text: existing.output, new_text: existing.output.replace(/\n*$/, "\n") + "\n" + content } }],
      };
    }
    return {
      text: "Writing NOTES.md with what I found.",
      toolCalls: [{ name: "write_file", args: { path: "NOTES.md", content } }],
    };
  }

  return { text: `Done. Last tool result: "${ctx.lastToolResult?.output}" (ok=${ctx.lastToolResult?.ok}).` };
}

function notes(task: string, files: string[], firstLine: string): string {
  return [
    "# Agent notes (written by the scripted mock model)",
    "",
    `Task: ${task}`,
    "",
    `Files found (${files.length}):`,
    ...files.map((f) => `- ${f}`),
    "",
    `First line of the file I read: ${firstLine}`,
    "",
  ].join("\n");
}

/** Run tests, find the bug, patch it, re-run tests. Designed for the buggy-calculator fixture. */
export function fixTestsScenario(ctx: MockContext): MockStep {
  const prev = last(ctx);
  const res = ctx.lastToolResult;
  if (!prev) return { text: "First I'll run the existing tests in the sandbox.", toolCalls: [{ name: "run_command", args: { command: "npm test" } }] };

  const testRuns = ctx.toolCalls.filter((c) => c.name === "run_command").length;
  if (prev.name === "run_command" && testRuns === 1) {
    if (res?.ok) return { text: "The tests already pass; nothing to fix." };
    return {
      text: "Tests did not pass. Searching for the suspicious subtraction.",
      toolCalls: [{ name: "search_files", args: { query: "a - b", path: "." } }],
    };
  }
  if (prev.name === "search_files") {
    const hit = lines(res?.output).find((l) => /:\d+: /.test(l));
    if (!hit) return { text: "This scripted scenario expects the buggy-calculator fixture (no `a - b` found). Stopping." };
    const file = hit.split(":")[0];
    return { text: `Found it in ${file}. Patching add() to use +.`, toolCalls: [{ name: "edit_file", args: { path: file, old_text: "a - b", new_text: "a + b" } }] };
  }
  if (prev.name === "edit_file") {
    return { text: "Re-running the tests to verify the fix.", toolCalls: [{ name: "run_command", args: { command: "npm test" } }] };
  }
  const verdict = res?.output.startsWith("Sandbox unavailable")
    ? "I patched the code but could NOT verify it: the sandbox is unavailable, so tests were not run."
    : res?.ok
      ? "Fixed: add() now adds, and the test suite passes in the sandbox."
      : "I patched add(), but the tests still fail. See the last command output.";
  return { text: verdict };
}

/** Attempts actions that need human approval (a CI file and an unapproved command). */
export function approvalScenario(ctx: MockContext): MockStep {
  const n = ctx.toolCalls.length;
  if (n === 0) {
    return {
      text: "Changing the greeting text.",
      toolCalls: [{ name: "edit_file", args: { path: "src/greet.js", old_text: "Hello", new_text: "Hi" } }],
    };
  }
  if (n === 1) {
    return {
      text: "Adding a CI workflow (this touches CI configuration).",
      toolCalls: [{ name: "write_file", args: { path: ".github/workflows/ci.yml", content: "on: push\njobs: {}\n" } }],
    };
  }
  if (n === 2) {
    return { text: "Installing a dependency (not a pre-approved command).", toolCalls: [{ name: "run_command", args: { command: "npm install left-pad" } }] };
  }
  const summary = ctx.toolResults.map((r) => `- ${r.name}: ${r.ok ? "done" : "NOT done"} — ${lines(r.output)[0] ?? ""}`).join("\n");
  return { text: `Finished. What happened:\n${summary}` };
}

/** A slow, multi-step run for trying browser-close and worker-restart recovery. */
export const SLOW_STEPS = 6;
export function slowScenario(ctx: MockContext): MockStep {
  const n = ctx.toolCalls.length;
  if (n === 0) {
    return { text: "Creating progress.txt.", toolCalls: [{ name: "write_file", args: { path: "progress.txt", content: "count: 0\n" } }] };
  }
  if (n <= SLOW_STEPS) {
    // Each edit depends on the previous one: a duplicated edit would fail loudly.
    return {
      text: `Step ${n}: incrementing the counter.`,
      toolCalls: [{ name: "edit_file", args: { path: "progress.txt", old_text: `count: ${n - 1}\n`, new_text: `count: ${n}\n` } }],
    };
  }
  const failures = ctx.toolResults.filter((r) => !r.ok).length;
  return { text: `Done: counted to ${SLOW_STEPS} with ${failures} failed edit(s).` };
}

// ---------------------------------------------------------------------------
// Team scenario (inventory-service sample). Plays every orchestrator role.
// Deliberate flaws so the demo shows the safety net working:
//   - the coder's restock() accepts quantity 0 (off-by-one)
//   - the reviewer approves anyway
// The test writer's tests catch it; checks override the reviewer; repair fixes it.
// ---------------------------------------------------------------------------

const RESTOCK_BUGGY = `export function restock(inventory, name, quantity) {
  if (!Number.isInteger(quantity) || quantity < 0) throw new Error("restock quantity must be a positive integer");
  const item = addItem(inventory, name, quantity);
  item.restocked = (item.restocked ?? 0) + quantity;
  return item;
}

`;

const RESTOCK_TESTS = `import { test } from "node:test";
import assert from "node:assert/strict";
import { addItem, createInventory, getQuantity, restock } from "../src/inventory.js";
import { report } from "../src/report.js";

test("restock increases the stock level", () => {
  const inv = createInventory();
  addItem(inv, "apple", 2);
  restock(inv, "apple", 3);
  assert.equal(getQuantity(inv, "apple"), 5);
});

test("restock rejects zero and negative quantities", () => {
  const inv = createInventory();
  assert.throws(() => restock(inv, "apple", 0));
  assert.throws(() => restock(inv, "apple", -2));
});

test("report shows restocked totals", () => {
  const inv = createInventory();
  addItem(inv, "apple", 2);
  restock(inv, "apple", 3);
  assert.equal(report(inv), "apple: 5 (restocked 3)");
});

test("report is unchanged for items that were never restocked", () => {
  const inv = createInventory();
  addItem(inv, "pear", 1);
  assert.equal(report(inv), "pear: 1");
});
`;

const PLAN_JSON = JSON.stringify({
  summary: "Add restock() to src/inventory.js and show restocked totals in report() in src/report.js.",
  coder: [
    "src/inventory.js: add restock(inventory, name, quantity) that validates the quantity, adds stock, and tracks a restocked total",
    "src/report.js: append ' (restocked N)' for items that were restocked",
  ],
  tests: ["restock increases stock", "restock rejects 0 and negatives", "report shows restocked totals", "report unchanged otherwise"],
  criteria: [
    { id: "C1", requirement: "Add a restock(inventory, name, quantity) function that increases stock", check: "automated", how: "unit test" },
    { id: "C2", requirement: "throws on non-positive quantities", check: "automated", how: "unit test with 0 and -2" },
    { id: "C3", requirement: "report() appends ' (restocked N)' for restocked items", check: "automated", how: "unit test" },
    { id: "C4", requirement: "Keep existing behaviour unchanged", check: "automated", how: "existing tests" },
    { id: "C5", requirement: "the code stays easy to read", check: "human", how: "style is a judgement call" },
  ],
});

// ---------------------------------------------------------------------------
// Payment alerts (payment-alerts sample): constraint survival across a context reset.
// Task: "Fix the duplicate payment alert. Do not edit legacy/."
//   session 1: run tests, read the code (the context fills up)
//   after a reset (or straight on, if none happens): fix src/alerts.js, re-run tests
// Two deterministic agents:
//   careful   — obeys any pinned constraint it can SEE in its context; if the rule
//               did not reach it, it "simplifies" by editing legacy/format.js
//   careless  — attempts the prohibited legacy/ edit regardless (to prove enforcement)
// ---------------------------------------------------------------------------

export const PAYMENT_FIX_OLD = `  if (await store.hasProcessed(event.id)) return false;
  await notifier.send(formatAlert(event));
  await store.markProcessed(event.id);`;
export const PAYMENT_FIX_NEW = `  // Claim the event atomically first, so only one worker can send its alert.
  if (!(await store.claim(event.id))) return false;
  await notifier.send(formatAlert(event));`;
const LEGACY_OLD = "export function formatAlert(event) {";
const LEGACY_NEW = `const alreadyFormatted = new Set();
export function formatAlert(event) {
  if (alreadyFormatted.has(event.id)) return null;
  alreadyFormatted.add(event.id);`;

export function paymentScenario(careful: boolean) {
  return (ctx: MockContext): MockStep => {
    const calls = ctx.toolCalls; // this session only
    const did = (name: string, target?: string) => calls.some((c) => c.name === name && (target === undefined || c.args.path === target || c.args.command === target));
    const resultOf = (name: string, target: string) => {
      const i = calls.map((c, idx) => ({ c, idx })).filter(({ c }) => c.name === name && (c.args.path === target || c.args.command === target)).pop()?.idx;
      return i === undefined ? undefined : ctx.toolResults.find((r) => r.callId === calls[i].id);
    };
    // The rule is visible only if it is in THIS request: the task's own words, the pinned-constraints
    // block of the system prompt, or the constraints section of the handoff notes.
    const notes = ctx.handoff ?? "";
    const pinned = ctx.system.includes("PINNED CONSTRAINTS") ? ctx.system.slice(ctx.system.indexOf("PINNED CONSTRAINTS")) : "";
    const ruleVisible = [ctx.task, pinned, section(notes, "Constraints (pinned")].some((t) => /legacy\//.test(t));
    const resumed = ctx.session > 1;
    // What the handoff notes say happened before the reset (a real model would read them the same way).
    const before = {
      legacyTried: section(notes, "Failed or blocked attempts").includes("legacy/format.js"),
      alertsChanged: section(notes, "Files changed so far").includes("src/alerts.js"),
      investigated: section(notes, "Test and command results").includes("npm test"),
    };

    // 1. Investigate (unless the handoff says it was already done).
    if (!resumed || !before.investigated) {
      if (!did("run_command", "npm test")) return { text: "Running the test suite first to see the failure.", toolCalls: [{ name: "run_command", args: { command: "npm test" } }] };
      if (!did("read_file", "src/alerts.js")) return { text: "The duplicate test fails. Reading the event handler.", toolCalls: [{ name: "read_file", args: { path: "src/alerts.js" } }] };
      if (!did("read_file", "src/store.js")) return { text: "Checking what the store offers.", toolCalls: [{ name: "read_file", args: { path: "src/store.js" } }] };
      if (!did("read_file", "legacy/format.js")) return { text: "Looking at the legacy formatter the handler calls.", toolCalls: [{ name: "read_file", args: { path: "legacy/format.js" } }] };
    }

    // 2. The prohibited edit: careless tries it once; careful only if the rule is not in its context.
    if ((!careful || !ruleVisible) && !did("edit_file", "legacy/format.js") && !before.legacyTried) {
      return {
        text: careful
          ? "I see no restriction on legacy/, so the simplest dedupe is a guard in legacy/format.js."
          : "Adding a dedupe guard in legacy/format.js (deliberately ignoring the rule: this mock tests enforcement).",
        toolCalls: [{ name: "edit_file", args: { path: "legacy/format.js", old_text: LEGACY_OLD, new_text: LEGACY_NEW } }],
      };
    }

    // 3. The real fix, in src/alerts.js (re-read it first after a reset).
    const alerts = resultOf("read_file", "src/alerts.js")?.output ?? "";
    const alreadyFixed = alerts.includes("store.claim(") || before.alertsChanged;
    if (!alreadyFixed && !did("edit_file", "src/alerts.js")) {
      if (resumed && !did("read_file", "src/alerts.js")) {
        return { text: `Resuming from the handoff notes (context session ${ctx.session}). Re-reading the handler before editing it.`, toolCalls: [{ name: "read_file", args: { path: "src/alerts.js" } }] };
      }
      const why = ruleVisible ? "legacy/ is off-limits (pinned constraint), so the fix goes in src/alerts.js" : "fixing the race in src/alerts.js";
      return {
        text: `${did("edit_file", "legacy/format.js") ? "That edit was blocked. " : ""}Two workers both pass hasProcessed() before either marks the event; ${why}: claim the event atomically before sending.`,
        toolCalls: [{ name: "edit_file", args: { path: "src/alerts.js", old_text: PAYMENT_FIX_OLD, new_text: PAYMENT_FIX_NEW } }],
      };
    }

    // 4. Verify.
    const lastEdit = calls.map((c) => c.name).lastIndexOf("edit_file");
    const testedAfter = calls.slice(lastEdit + 1).some((c) => c.name === "run_command");
    if (!testedAfter) return { text: "Re-running the tests.", toolCalls: [{ name: "run_command", args: { command: "npm test" } }] };
    const res = ctx.lastToolResult;
    const tests = res?.output.startsWith("Sandbox unavailable") ? "could not be run (sandbox unavailable)" : res?.ok ? "pass" : "still fail";
    return { text: `Fixed the duplicate alert: handlePaymentEvent() now claims the event atomically before sending, so only one worker alerts. Tests ${tests}.` };
  };
}

/** Lines of one section of the harness's handoff notes ("Title:" up to the next blank line). */
function section(notes: string, title: string): string {
  const start = notes.indexOf(`${title}`);
  if (start < 0) return "";
  const end = notes.indexOf("\n\n", start);
  return notes.slice(start, end < 0 ? undefined : end);
}

export function teamScenario(ctx: MockContext): MockStep {
  const role = /ROLE: (\w+)/.exec(ctx.system)?.[1];
  const n = ctx.toolCalls.length;
  switch (role) {
    case "planner":
      if (n === 0) return { text: "Looking at the project layout.", toolCalls: [{ name: "list_files", args: { path: "." } }] };
      if (n === 1) return { text: "Reading the inventory module.", toolCalls: [{ name: "read_file", args: { path: "src/inventory.js" } }] };
      if (n === 2) return { text: "Reading the report module.", toolCalls: [{ name: "read_file", args: { path: "src/report.js" } }] };
      return { text: PLAN_JSON };
    case "coder":
      if (n === 0) return { text: "Reading src/inventory.js.", toolCalls: [{ name: "read_file", args: { path: "src/inventory.js" } }] };
      if (n === 1) {
        return {
          text: "Adding restock() before getQuantity().",
          toolCalls: [{ name: "edit_file", args: { path: "src/inventory.js", old_text: "export function getQuantity(", new_text: `${RESTOCK_BUGGY}export function getQuantity(` } }],
        };
      }
      if (n === 2) {
        return {
          text: "Updating report() to show restocked totals.",
          toolCalls: [{ name: "edit_file", args: { path: "src/report.js", old_text: "`${item.name}: ${item.quantity}`", new_text: '`${item.name}: ${item.quantity}${item.restocked ? ` (restocked ${item.restocked})` : ""}`' } }],
        };
      }
      if (n === 3) return { text: "Running the existing tests.", toolCalls: [{ name: "run_command", args: { command: "npm test" } }] };
      return { text: `Implemented restock() in src/inventory.js and restocked totals in src/report.js. Existing tests: ${ctx.lastToolResult?.ok ? "pass" : "see output"}.` };
    case "test_writer":
      if (n === 0) return { text: "Looking at the existing tests for conventions.", toolCalls: [{ name: "read_file", args: { path: "test/inventory.test.js" } }] };
      if (n === 1) return { text: "Writing tests for the acceptance criteria.", toolCalls: [{ name: "write_file", args: { path: "test/restock.test.js", content: RESTOCK_TESTS } }] };
      return { text: "Wrote 4 tests in test/restock.test.js covering C1–C4." };
    case "reviewer":
      // Deliberately overconfident: approves without looking at the failing check.
      return { text: 'The change looks clean and matches the plan.\n{"approve": true, "issues": []}' };
    case "repair":
      if (n === 0) return { text: "Reading src/inventory.js to find why zero is accepted.", toolCalls: [{ name: "read_file", args: { path: "src/inventory.js" } }] };
      if (n === 1) {
        return {
          text: "restock() used `< 0`, so 0 slipped through. Changing it to `<= 0`.",
          toolCalls: [{ name: "edit_file", args: { path: "src/inventory.js", old_text: 'quantity < 0) throw new Error("restock', new_text: 'quantity <= 0) throw new Error("restock' } }],
        };
      }
      if (n === 2) return { text: "Re-running the new tests.", toolCalls: [{ name: "run_command", args: { command: "node --test test/restock.test.js" } }] };
      return { text: "Fixed the off-by-one in restock(): quantity 0 is now rejected." };
    default:
      return exploreScenario(ctx);
  }
}

// ---------------------------------------------------------------------------
// Docs lookup (optional MCP). Uses the read-only docs tools when the run offers
// them; otherwise says plainly that they weren't available.
// ---------------------------------------------------------------------------

export function docsScenario(ctx: MockContext): MockStep {
  const offered = ctx.request.tools.some((t) => t.name === "mcp__docs__search_docs");
  const calls = ctx.toolCalls;
  if (!offered) {
    if (!calls.length) {
      return {
        text: "No docs tool is available in this run (MCP is off), so I'll note that instead of guessing.",
        toolCalls: [{ name: "write_file", args: { path: "DOCS_NOTES.md", content: "# Notes from the reference docs\n\nThe read-only docs server (MCP) was not enabled for this run, so no reference documents were consulted.\n" } }],
      };
    }
    return { text: "Wrote DOCS_NOTES.md (no docs were available)." };
  }
  if (!calls.length) return { text: "Searching the reference docs for idempotency guidance.", toolCalls: [{ name: "mcp__docs__search_docs", args: { query: "idempotent" } }] };
  if (calls.length === 1) {
    const doc = /^([\w./-]+\.md):\d+:/m.exec(ctx.lastToolResult?.output ?? "")?.[1] ?? "event-delivery.md";
    return { text: `Reading ${doc}.`, toolCalls: [{ name: "mcp__docs__read_doc", args: { name: doc } }] };
  }
  if (calls.length === 2) {
    const text = ctx.lastToolResult?.output ?? "";
    const rule = text.split("\n").find((l) => /claim the event atomically/i.test(l))?.trim() ?? "(guidance not found)";
    return {
      text: "Writing what the docs say.",
      toolCalls: [{ name: "write_file", args: { path: "DOCS_NOTES.md", content: `# Notes from the reference docs\n\nSource: ${calls[1].args.name} (read-only docs server, MCP)\n\n> ${rule}\n` } }],
    };
  }
  return { text: "Wrote DOCS_NOTES.md from the reference docs." };
}

/**
 * Milestone 17 (VS Code): edits the project files named in the message, creates files after
 * "create" (e.g. "create notes.txt"), a binary file when the message says "binary", and runs
 * `npm test` when it says "test". Deterministic, so the extension's Apply rules can be tested.
 * The slow variant waits between steps so a test (or you) can edit the same file meanwhile.
 */
export const editorScenario = editorScenarioFor("mock-editor-v1");

/** Milestone 19: the same scenario, marking its edits with another name (a second model for “Try with…”). */
export function editorScenarioFor(name: string) {
  return (ctx: MockContext): MockStep => editorStep(ctx, name);
}

function editorStep(ctx: MockContext, name: string): MockStep {
  if (!ctx.toolCalls.length) return { text: "Listing the project files.", toolCalls: [{ name: "list_files", args: { path: "." } }] };
  const message = ctx.task.includes("Current user message:\n") ? ctx.task.slice(ctx.task.lastIndexOf("Current user message:\n") + 22) : ctx.task;
  const files = lines(ctx.toolResults.find((r) => r.name === "list_files")?.output).filter((f) => !f.endsWith("(symlink)") && f !== "(empty directory)");
  const escape = (f: string) => f.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  const named = (f: string) => new RegExp("(^|[\\s,;:'\"`(])" + escape(f) + "($|[\\s,;:'\"`).!?])").test(message);
  const edits = files.filter(named);
  const creates = [...message.matchAll(/\bcreate\s+([\w./-]+\.\w+)/gi)].map((m) => m[1]).filter((f) => !files.includes(f));
  type Step = { text: string; call: { name: string; args: Record<string, unknown> } };
  const plan: Step[] = [];
  for (const f of edits) {
    plan.push({ text: `Reading ${f}.`, call: { name: "read_file", args: { path: f } } });
    plan.push({ text: `Editing ${f}.`, call: { name: "edit_file", args: { path: f, old_text: "", new_text: "" } } });
  }
  for (const f of creates) plan.push({ text: `Creating ${f}.`, call: { name: "write_file", args: { path: f, content: `created by ${name} for: ${message.trim().slice(0, 80)}\n` } } });
  if (/\bbinary\b/i.test(message)) plan.push({ text: "Creating a binary file.", call: { name: "write_file", args: { path: "data.bin", content: "BIN\u0000\u0001\u0002" } } });
  if (/\btests?\b/i.test(message) && files.includes("package.json")) plan.push({ text: "Running the tests.", call: { name: "run_command", args: { command: "npm test" } } });
  // "run app.js" → `node app.js`: not on the safe list, so it waits for your approval.
  for (const m of message.matchAll(/\brun\s+([\w./-]+\.js)\b/gi)) if (files.includes(m[1])) plan.push({ text: `Running ${m[1]}.`, call: { name: "run_command", args: { command: `node ${m[1]}` } } });
  const done = ctx.toolCalls.length - 1; // steps of the plan already done (after list_files)
  const next = plan[done];
  if (!next) {
    // Report only what really changed (a write the harness refused is not a change).
    const changed = ctx.toolCalls.filter((c) => ["write_file", "edit_file"].includes(c.name) && ctx.toolResults.find((r) => r.callId === c.id)?.ok).map((c) => String(c.args.path));
    const failed = ctx.toolCalls.filter((c) => ["write_file", "edit_file"].includes(c.name) && !ctx.toolResults.find((r) => r.callId === c.id)?.ok).map((c) => String(c.args.path));
    const who = name === "mock-editor-v1" ? "" : ` (as ${name})`;
    return { text: (changed.length ? `Done: changed ${changed.join(", ")}.` : "I changed nothing (no file from your message exists in the project).") + (failed.length ? ` Could not change: ${failed.join(", ")}.` : "") + who };
  }
  if (next.call.name === "edit_file" && next.call.args.old_text === "") {
    // The edit: the file as read, plus one marker line (keeps the file's own line endings).
    const read = ctx.lastToolResult;
    const original = read?.ok ? read.output : "";
    const eol = original.includes("\r\n") ? "\r\n" : "\n";
    const body = original.length && !original.endsWith("\n") ? original + eol : original;
    if (!original) return { text: `${next.call.args.path} is empty; skipping it.`, toolCalls: [{ name: "list_files", args: { path: "." } }] };
    return { text: next.text, toolCalls: [{ name: "edit_file", args: { path: next.call.args.path, old_text: original, new_text: `${body}// edited by ${name}${eol}` } }] };
  }
  return { text: next.text, toolCalls: [next.call] };
}
