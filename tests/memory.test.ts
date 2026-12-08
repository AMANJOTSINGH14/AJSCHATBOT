import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEMORY_CONFIG,
  asksAboutThePast,
  renderHistory,
  buildExtractRequest,
  categorize,
  ftsQuery,
  isNearDuplicate,
  isRecallQuestion,
  looksSecret,
  looksSensitive,
  matchForget,
  parseExplicit,
  parseExtractorReply,
  renderMemory,
  selectCategories,
  shouldExtract,
  type EntryLike,
} from "../src/core/memory";
import { MockMemoryExtractor } from "../src/core/providers/mockMemoryExtractor";

// Milestone 16: the local, deterministic parts of memory (no database, no model).

const caps = DEFAULT_MEMORY_CONFIG.caps;
const E = (id: number, category: EntryLike["category"], text: string): EntryLike => ({ id, category, text });

describe("category selection is local and deterministic", () => {
  it("picks categories from keywords, code, an open project and words shared with saved entries", () => {
    expect(selectCategories("Why is my Docker container OOMing?")).toEqual(["coding"]);
    expect(selectCategories("Any quick high-protein dinner ideas?")).toEqual(["food"]);
    expect(selectCategories("Best chicken marinade recipe?")).toEqual(["food"]);
    expect(selectCategories("Recommend a movie for tonight")).toEqual(["interests"]);
    expect(selectCategories("hello there")).toEqual([]);
    expect(selectCategories("hello there", { project: true })).toEqual(["coding"]);
    expect(selectCategories("look:\n```js\nconst a = 1\n```")).toEqual(["coding"]);
    // No food keyword, but it shares a word with a saved food entry.
    expect(selectCategories("is peanut sauce ok for me?", { entries: [E(1, "food", "Allergic to peanuts")] })).toEqual(["food"]);
    // Always-on categories are never returned (they are always sent anyway).
    expect(selectCategories("keep answers short", { entries: [E(2, "style", "Short answers")] })).not.toContain("style");
  });

  it("returns the same answer every time", () => {
    const msg = "I'm stuck debugging an Express route, and what should I cook tonight?";
    const runs = new Set(Array.from({ length: 20 }, () => JSON.stringify(selectCategories(msg))));
    expect(runs.size).toBe(1);
    expect(selectCategories(msg)).toEqual(["coding", "food"]);
  });

  it("categorizes things the user asked to remember", () => {
    expect(categorize("Keep answers short and in bullets")).toBe("style");
    expect(categorize("I'm vegetarian")).toBe("food");
    expect(categorize("I use a Windows laptop with VS Code")).toBe("tools");
    expect(categorize("My name is Aman")).toBe("about");
    expect(categorize("Prefers TypeScript")).toBe("coding");
    expect(categorize("The blue door code thing is 42")).toBe("coding");
    expect(categorize("Birthday is in March")).toBe("other");
  });
});

describe("rendering: frozen system block + this-message block, within caps", () => {
  const entries = [E(1, "style", "Short, direct answers"), E(2, "about", "Student building AJS"), E(3, "coding", "Prefers TypeScript"), E(4, "food", "Vegetarian")];

  it("always sends Response style + About you; the snapshot adds the first message's categories; later ones go with the message", () => {
    const m = renderMemory({ entries, snapshotCategories: ["coding"], lateCategories: ["food", "coding"], caps });
    expect(m.system).toContain("Response style:\n- Short, direct answers");
    expect(m.system).toContain("About you:\n- Student building AJS");
    expect(m.system).toContain("Coding:\n- Prefers TypeScript");
    expect(m.system).not.toContain("Vegetarian");
    expect(m.message).toContain("Food & lifestyle:\n- Vegetarian");
    expect(m.message).not.toContain("TypeScript"); // already in the frozen part
    expect(m.always.categories).toEqual(["style", "about"]);
  });

  it("a food-only chat still gets the response style", () => {
    const m = renderMemory({ entries, snapshotCategories: ["food"], caps });
    expect(m.system).toContain("Short, direct answers");
    expect(m.system).toContain("Vegetarian");
  });

  it("project memory joins the frozen part; nothing saved means no block at all", () => {
    const m = renderMemory({ entries: [], projectEntries: [E(9, "project", "Uses SQLite")], snapshotCategories: ["coding"], caps });
    expect(m.system).toContain("Project memory:\n- Uses SQLite");
    expect(renderMemory({ entries: [], snapshotCategories: ["coding"], caps }).system).toBeNull();
  });

  it("caps hold: the always part ≤ ~150 tokens, the snapshot ≤ ~500, extra entries are dropped", () => {
    const many = Array.from({ length: 80 }, (_, i) => E(100 + i, i % 2 ? "style" : "coding", `A fairly long remembered preference number ${i} with several words in it`));
    const m = renderMemory({ entries: many, snapshotCategories: ["coding"], caps });
    expect(Math.ceil(m.always.text.length / 3.5)).toBeLessThanOrEqual(caps.alwaysTokens);
    expect(Math.ceil(m.snapshot.text.length / 3.5)).toBeLessThanOrEqual(caps.snapshotTokens);
    expect(m.always.dropped + m.snapshot.dropped).toBeGreaterThan(0);
  });
});

describe("explicit remember / forget (local)", () => {
  it("finds commands, but not recall questions or reminders about the task", () => {
    expect(parseExplicit("Remember that I'm vegetarian.").remember).toEqual(["I'm vegetarian"]);
    expect(parseExplicit("please remember: I use tabs, not spaces").remember).toEqual(["I use tabs, not spaces"]);
    expect(parseExplicit("Do you remember what we decided?").remember).toEqual([]);
    expect(parseExplicit("Remember when we fixed the parser?").remember).toEqual([]);
    expect(parseExplicit("Don't forget to add tests").forget).toEqual([]);
    expect(parseExplicit("Forget that I like Python.").forget).toEqual(["I like Python"]);
    expect(parseExplicit("forget everything about me").forgetAll).toBe(true);
    expect(parseExplicit("forget it").forget).toEqual([]);
  });

  it("matches a forget phrase to the entries it means", () => {
    const pool = [E(1, "coding", "Prefers Python"), E(2, "food", "Vegetarian"), E(3, "coding", "Uses Python 3.12 at work")];
    expect(matchForget("I like Python", pool).map((e) => e.id)).toEqual([1, 3]);
    expect(matchForget("that I'm vegetarian", pool).map((e) => e.id)).toEqual([2]);
    expect(matchForget("my cat's name", pool)).toEqual([]);
  });
});

describe("the local filter before the extractor", () => {
  it("skips short commands and plain questions; lets first-person facts and preferences through", () => {
    expect(shouldExtract("looks good, run the tests").run).toBe(false);
    expect(shouldExtract("try again").run).toBe(false);
    expect(shouldExtract("ok").run).toBe(false);
    expect(shouldExtract("How does BGP routing work?").run).toBe(false);
    expect(shouldExtract("Debug this Express route").run).toBe(false);
    // Requests and questions that merely mention the user: no call.
    expect(shouldExtract("Tell me about the Roman empire").run).toBe(false);
    expect(shouldExtract("think hard: design the architecture for our payment service").run).toBe(false);
    expect(shouldExtract("Which database did we pick?").run).toBe(false);
    expect(shouldExtract("How do I center a div in CSS?").run).toBe(false);
    expect(shouldExtract("I'm a backend developer. How do I center a div?").run).toBe(true);
    expect(shouldExtract("I'm stuck debugging a SQLite lock right now, btw I switched my backend stack to TypeScript permanently.").run).toBe(true);
    expect(shouldExtract("Always answer in bullet points").run).toBe(true);
    expect(shouldExtract("remember that I'm vegan").run).toBe(true);
  });
});

describe("the extractor contract: ADD / UPDATE(id) / DELETE(id) / NOOP", () => {
  it("sends only the message (code omitted) and the current entries, with just-saved ids protected", () => {
    const msgs = buildExtractRequest({ message: "I switched to TypeScript\n```ts\nconst secret = 1\n```", entries: [E(12, "coding", "Prefers Python")], project: null, maxInputChars: 2000, justSaved: [13] });
    const body = String((msgs[1] as { content: string }).content);
    expect(body).toContain("12 [coding] Prefers Python");
    expect(body).toContain("[code omitted]");
    expect(body).not.toContain("const secret");
    expect(body).toContain("Entries 13 were just saved");
    expect(String((msgs[0] as { content: string }).content)).toContain("UPDATE that id instead of adding");
  });

  it("validates strictly: unknown ids, ops and categories are dropped", () => {
    const r = parseExtractorReply('Sure! {"actions":[{"op":"UPDATE","id":12,"text":"Uses TypeScript for backend"},{"op":"DELETE","id":99},{"op":"ADD","category":"pets","text":"x"},{"op":"NOOP"},{"op":"ADD","category":"food","text":"Vegetarian"}]}', new Set([12]));
    expect(r.parsed).toBe(true);
    expect(r.actions).toEqual([
      { op: "UPDATE", id: 12, text: "Uses TypeScript for backend" },
      { op: "ADD", category: "food", text: "Vegetarian" },
    ]);
    expect(r.dropped).toBe(2);
    expect(parseExtractorReply("no json here", new Set()).parsed).toBe(false);
  });

  it("the $0 mock extractor updates instead of duplicating, and ignores task chatter", async () => {
    const msgs = buildExtractRequest({ message: "I'm stuck debugging a SQLite lock right now, btw I switched my backend stack to TypeScript permanently.", entries: [E(12, "coding", "Prefers Python")], project: null, maxInputChars: 2000 });
    const reply = await new MockMemoryExtractor().complete({ messages: msgs, tools: [] });
    const r = parseExtractorReply(reply.text, new Set([12]));
    expect(r.actions).toEqual([{ op: "UPDATE", id: 12, text: "Uses TypeScript now (was: Prefers Python)" }]);
    const none = await new MockMemoryExtractor().complete({ messages: buildExtractRequest({ message: "can you explain closures", entries: [], maxInputChars: 2000 }), tools: [] });
    expect(JSON.parse(none.text)).toEqual({ actions: [{ op: "NOOP" }] });
  });

  it("near-duplicates are recognized", () => {
    expect(isNearDuplicate("Prefers TypeScript", "prefers typescript.")).toBe(true);
    expect(isNearDuplicate("Prefers TypeScript", "Prefers Python")).toBe(false);
  });
});

describe("safety", () => {
  it("secrets are never memory; sensitive topics need an explicit request", () => {
    expect(looksSecret("my api key is sk-proj-abcdefghijklmnopqrstuvwxyz123456")).toBe(true);
    expect(looksSecret("the wifi password is hunter2")).toBe(true);
    expect(looksSecret("Prefers dark mode")).toBe(false);
    expect(looksSensitive("Has diabetes")).toBe(true);
    expect(looksSensitive("Is a practicing Sikh")).toBe(true);
    expect(looksSensitive("Monthly salary is 80k")).toBe(true);
    expect(looksSensitive("Vegetarian")).toBe(false);
  });
});

describe("past-chat search", () => {
  it("turns a question into an OR query without stopwords or recall words", () => {
    expect(ftsQuery("What did we decide about routing?")).toEqual({ query: '"routing"', terms: ["routing"] });
    expect(ftsQuery("What did we decide about Auto routing and difficulty tiers?")?.query).toBe('"auto" OR "routing" OR "difficulty" OR "tiers"');
    expect(ftsQuery("what did we say last time?")).toBeNull();
  });

  it("knows a recall question when it sees one", () => {
    expect(isRecallQuestion("What did we decide about routing?")).toBe(true);
    expect(isRecallQuestion("In our earlier chat you suggested a library")).toBe(true);
    expect(isRecallQuestion("How does BGP routing work?")).toBe(false);
    expect(isRecallQuestion("Explain what a decision tree is")).toBe(false);
    // Questions about the user's past (also without "?").
    expect(isRecallQuestion("do u know i where i used to live")).toBe(true);
    expect(isRecallQuestion("What was my previous job?")).toBe(true);
    expect(isRecallQuestion("I used to live in Ohio")).toBe(false); // a statement, not a question
    expect(ftsQuery("do u know i where i used to live")).toEqual({ query: '"live"', terms: ["live"] });
  });

  it("replaced notes answer a question about the past, labelled as no longer true", () => {
    const active = new Map([[2, E(2, "about", "Lives in Florida")]]);
    const history = [{ ...E(1, "about", "Lives in Baltimore"), replaced_by: 2, updated_at: "2026-12-08T19:14:41Z" }, { ...E(3, "food", "Eats meat"), replaced_by: null }];
    const block = renderHistory(history, { message: "where did i use to live", activeById: active, usedCategories: ["about"], maxTokens: 200 })!;
    expect(block).toContain("- Lives in Baltimore (replaced by: Lives in Florida, 2026-12-08)");
    expect(block).not.toContain("Eats meat");
    expect(asksAboutThePast("where did i use to live")).toBe(true);
    expect(asksAboutThePast("Where should I go hiking?")).toBe(false);
    expect(shouldExtract("do u know i where i used to live").run).toBe(false);
  });
});
