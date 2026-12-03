import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { taskPostSchema } from "./task-posts.js";

it("requires a distinct parent only for depths one through three", () => {
  const root = {
    id: randomUUID(), channelId: randomUUID(), createdBy: randomUUID(), createdAt: new Date().toISOString(),
    parentTaskId: null, delegationDepth: 0, title: "Publish", description: "", intent: "publish",
    claimedAt: null, claimedByAgentId: null, claimedByAgentName: null,
    resolution: null, resolvedAt: null, resolvedBy: null, result: null,
  };
  const child = { ...root, id: randomUUID(), parentTaskId: root.id, delegationDepth: 3 };
  expect(taskPostSchema.safeParse(root).success).toBe(true);
  expect(taskPostSchema.safeParse(child).success).toBe(true);
  for (const invalid of [
    { ...root, delegationDepth: 1 }, { ...child, delegationDepth: 0 },
    { ...child, delegationDepth: 4 }, { ...child, parentTaskId: child.id },
  ]) expect(taskPostSchema.safeParse(invalid).success).toBe(false);
});
