import { z } from "zod";

export const createTaskPostSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000).default(""),
}).strict();

export const claimTaskPostSchema = z.object({ agentId: z.string().uuid() }).strict();

export const taskPostSchema = z.object({
  id: z.uuid(),
  channelId: z.uuid(),
  createdBy: z.uuid(),
  title: z.string(),
  description: z.string(),
  createdAt: z.iso.datetime(),
  claimedAt: z.iso.datetime().nullable(),
  claimedByAgentId: z.uuid().nullable(),
  claimedByAgentName: z.string().nullable(),
});
export type TaskPost = z.infer<typeof taskPostSchema>;

export const taskClaimantSchema = z.object({ id: z.uuid(), name: z.string() });
export type TaskClaimant = z.infer<typeof taskClaimantSchema>;
