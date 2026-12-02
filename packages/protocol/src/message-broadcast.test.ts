import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { messageBroadcastSchema, messageSchema } from "./index.js";

it("distinguishes persisted broadcasts from client sends", () => {
  const root = { t: "msg", id: randomUUID(), channelId: randomUUID(), text: "hello" };
  expect(messageBroadcastSchema.parse(root)).toEqual(root);
  const reply = { ...root, threadId: randomUUID(), kind: "agent", from: "helper", via: randomUUID() };
  expect(messageBroadcastSchema.parse(reply)).toEqual(reply);
  expect(messageSchema.safeParse(reply).success).toBe(false);
  expect(messageBroadcastSchema.safeParse({ ...root, threadId: "invalid" }).success).toBe(false);
  expect(messageBroadcastSchema.safeParse({ ...root, kind: "agent" }).success).toBe(false);
});
