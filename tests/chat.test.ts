import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { appPaths } from "../src/config";
import { chatHistory, listChats, sendFollowUp } from "../src/server/chat";
import { enqueueRun } from "../src/server/runService";
import { getRun, openDb } from "../src/store/db";
import { uncoveredTurns } from "../src/store/chatSummary";
import { rmrf, tmpDir, emptyProject } from "./helpers";

it("continues a finished chat once with its files, dialogue, model and pinned rules", () => {
  const data = tmpDir();
  const db = openDb(":memory:");
  try {
    const paths = appPaths(data);
    // A sample project: follow-ups continue from the previous turn's workspace.
    // (Empty-folder chats start from their save folder instead: see the test below.)
    const first = enqueueRun(db, paths, { task: "Explore this project. Do not edit legacy/.", source: { kind: "fixture", name: "hello-service" }, modelId: "mock-explore-v1", dataPolicy: { allowedProviders: [] } });
    expect(() => sendFollowUp(db, paths, first.runId, "Explain it")).toThrow(/finish/);
    fs.writeFileSync(path.join(first.workspace, "NOTES.md"), "Earlier work");
    db.prepare("UPDATE runs SET status='succeeded', final_text=? WHERE id=?").run("Found two modules.", first.runId);
    const next = sendFollowUp(db, paths, first.runId, "Explain the second module");
    const row = getRun(db, next.runId)!;
    expect(fs.readFileSync(path.join(row.workspace, "NOTES.md"), "utf8")).toBe("Earlier work");
    // Milestone 10: the task is only the new message; the earlier dialogue is assembled by the worker.
    expect(row.task).toBe("Explain the second module");
    expect(JSON.parse(row.chat_history!)).toEqual({ state: "pending" });
    expect(uncoveredTurns(db, next.runId, null)).toMatchObject([{ id: first.runId, n: 1, reply: "Found two modules.", status: "succeeded" }]);
    expect(row.constraints).toContain("Do not edit legacy/");
    expect(row.model_id).toBe("mock-explore-v1");
    expect(JSON.parse(row.data_policy!)).toEqual({ allowedProviders: [] });
    expect(() => sendFollowUp(db, paths, first.runId, "Duplicate")).toThrow(/newer reply/);
    expect(listChats(db)).toMatchObject([{ id: next.runId, title: "Explore this project. Do not edit legacy/." }]);
    expect(chatHistory(db, first.runId).map(t => t.message)).toEqual(["Explore this project. Do not edit legacy/.", "Explain the second module"]);
  } finally {
    db.close();
    rmrf(data);
  }
});

it("Empty-folder follow-ups copy nothing at send time: the worker snapshots the save folder when the turn starts", () => {
  const data = tmpDir();
  const db = openDb(":memory:");
  const project = emptyProject();
  try {
    const paths = appPaths(data);
    const first = enqueueRun(db, paths, { task: "Start a CLI", source: project, modelId: "mock-explore-v1", dataPolicy: { allowedProviders: [] } });
    fs.writeFileSync(path.join(first.workspace, "AJS-COPY.md"), "only in AJS's previous copy");
    db.prepare("UPDATE runs SET status='succeeded', final_text='ok' WHERE id=?").run(first.runId);
    const next = getRun(db, sendFollowUp(db, paths, first.runId, "Add tests").runId)!;
    expect(fs.readdirSync(next.workspace)).toEqual([]);
    expect(next.output_dir).toBe(getRun(db, first.runId)!.output_dir);
    expect(next.output_snapshot).toBeNull();
    expect(next.source_note).toMatch(/fresh snapshot of the save folder/);
  } finally {
    db.close();
    rmrf(data);
    rmrf(path.dirname(project.outputDir));
  }
});
