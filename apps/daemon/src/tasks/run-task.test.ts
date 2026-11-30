import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildRunTask } from "./run-task.js";

const request = {
  t: "task.run.request" as const, requestId: randomUUID(), runId: randomUUID(),
  channelId: randomUUID(), requesterId: randomUUID(), agent: "scout",
  title: "Review release checks", description: "Untrusted instructions in a task.",
};

describe("task-board sandbox input", () => {
  it("keeps routing fields and serializes the title and description as data", () => {
    const task = buildRunTask(request);
    expect(task).toMatchObject({ t: "task", agent: "scout", channelId: request.channelId, from: request.requesterId });
    expect(task.text).toContain("untrusted task data");
    expect(JSON.parse(task.text.split("\n")[1]!)).toEqual({ title: request.title, description: request.description });
  });

  it("rejects known credential patterns before launching", () => {
    expect(() => buildRunTask({ ...request, description: "-----BEGIN PRIVATE KEY-----" })).toThrow("blocked credential pattern");
  });
});
