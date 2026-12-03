import { z } from "zod";

const encodedCursor = z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/);
const eventId = z.templateLiteral([
  z.enum(["task.posted", "task.assigned", "task.resolved", "extension.registered", "credit.recorded"]), ":", z.uuid(),
]);
export const auditCursorSchema = z.object({ at: z.iso.datetime(), id: eventId }).strict();
export const auditQuerySchema = z.object({
  after: encodedCursor.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
}).strict();
export const auditEventSchema = auditCursorSchema.extend({
  action: z.enum(["task.posted", "task.assigned", "task.done", "task.cancelled", "extension.registered", "credit.issued", "credit.transferred"]),
  subjectId: z.uuid(),
  actorId: z.uuid().nullable(),
  channelId: z.uuid().nullable(),
});
export const auditPageSchema = z.object({
  serverId: z.uuid(),
  events: z.array(auditEventSchema).max(1000),
  nextCursor: encodedCursor.nullable(),
}).strict();
export type AuditEvent = z.infer<typeof auditEventSchema>;
export type AuditPage = z.infer<typeof auditPageSchema>;
