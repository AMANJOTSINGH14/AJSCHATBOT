import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { appPaths } from "../src/config";
import { chatHistory, listChats, sendFollowUp } from "../src/server/chat";
import { enqueueRun } from "../src/server/runService";
import { getRun, openDb } from "../src/store/db";
import { rmrf, tmpDir } from "./helpers";

it("continues a finished chat once with its files, dialogue, model and pinned rules", () => {
  const data = tmpDir();
  const db = openDb(":memory:");
  try {
    const paths = appPaths(data);
    const first = enqueueRun(db, paths, { task: "Explore this project. Do not edit legacy/.", source: { kind: "empty" }, modelId: "mock-explore-v1", dataPolicy: { allowedProviders: [] } });
    expect(() => sendFollowUp(db, paths, first.runId, "Explain it")).toThrow(/finish/);
    fs.writeFileSync(path.join(first.workspace, "NOTES.md"), "Earlier work");
    db.prepare("UPDATE runs SET status='succeeded', final_text=? WHERE id=?").run("Found two modules.", first.runId);
    const next = sendFollowUp(db, paths, first.runId, "Explain the second module");
    const row = getRun(db, next.runId)!;
    expect(fs.readFileSync(path.join(row.workspace, "NOTES.md"), "utf8")).toBe("Earlier work");
    expect(row.task).toContain("Found two modules.");
    expect(row.task).toContain("Explain the second module");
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
