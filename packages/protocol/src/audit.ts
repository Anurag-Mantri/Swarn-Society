import { z } from "zod";

export const auditEventSchema = z.object({
  id: z.string(),
  at: z.string().datetime(),
  action: z.string(),
  subjectId: z.string().uuid(),
  actorId: z.string().uuid().nullable(),
  channelId: z.string().uuid().nullable(),
});

export const auditPageSchema = z.object({
  serverId: z.string().uuid(),
  events: z.array(auditEventSchema),
  nextCursor: z.string().nullable(),
});

export type AuditEvent = z.infer<typeof auditEventSchema>;
export type AuditPage = z.infer<typeof auditPageSchema>;
