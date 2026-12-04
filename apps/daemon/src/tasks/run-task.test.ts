import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildRunTask, taskRunOutput } from "./run-task.js";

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

describe("task run response size", () => {
  it.each(["a", "界", "😀", "\u0001", '"', "\\", "界😀\u0001"])("fits serialized output into one frame for %j", (unit) => {
    const input = "a" + unit.repeat(9000);
    const output = taskRunOutput(request.requestId, input);
    const bytes = (value: string) => Buffer.byteLength(JSON.stringify({
      t: "task.run.response", requestId: request.requestId, result: { status: "succeeded", output: value },
    }));
    expect(input.startsWith(output)).toBe(true);
    expect(output.length).toBeGreaterThan(0);
    expect(output.length).toBeLessThanOrEqual(8000);
    expect(bytes(output)).toBeLessThanOrEqual(16384);
    const next = String.fromCodePoint(input.codePointAt(output.length)!);
    expect(bytes(output + next) > 16384 || (output + next).length > 8000).toBe(true);
    expect(output).not.toMatch(/[\uD800-\uDBFF]$/);
  });
});
