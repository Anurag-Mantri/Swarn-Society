import { expect, it } from "vitest";
import { auditCursorSchema, auditPageSchema, auditQuerySchema } from "./audit.js";

it("preserves microsecond event boundaries and validates paginated audit exports", () => {
  const id = "01945fd8-961c-7330-904b-10dbefd01001";
  const cursor = { at: "2026-12-02T13:50:11.000123Z", id: `task.resolved:${id}` };
  const after = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  expect(auditCursorSchema.parse(cursor)).toEqual(cursor);
  expect(auditQuerySchema.parse({ after, limit: "2" })).toEqual({ after, limit: 2 });
  const page = { serverId: id, events: [{ ...cursor, subjectId: id, actorId: id, channelId: id, action: "task.done" }], nextCursor: after };
  expect(auditPageSchema.parse(page)).toEqual(page);
  expect(auditPageSchema.parse({ ...page, events: [], nextCursor: null }).nextCursor).toBeNull();
  expect(auditCursorSchema.safeParse({ ...cursor, at: "invalid" }).success).toBe(false);
  expect(auditCursorSchema.safeParse({ ...cursor, id: "task.resolved:" + "-".repeat(36) }).success).toBe(false);
  expect(auditQuerySchema.safeParse({ after: "?bad" }).success).toBe(false);
  expect(auditPageSchema.safeParse({ ...page, events: [{ ...page.events[0], body: "private" }] }).success).toBe(false);
});
