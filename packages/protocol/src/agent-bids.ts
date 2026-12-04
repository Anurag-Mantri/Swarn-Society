import { z } from "zod";
import { taskBidDraftSchema, taskBidSchema } from "./task-posts.js";

const id = z.string().uuid();

export const taskBidRequestSchema = z.object({
  t: z.literal("task.bid.request"),
  requestId: id,
  channelId: id,
  requesterId: id,
  agent: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(160),
  description: z.string().max(1600),
}).strict();

export const taskBidResponseSchema = z.object({
  t: z.literal("task.bid.response"),
  requestId: id,
  result: z.discriminatedUnion("status", [
    z.object({ status: z.literal("proposed"), draft: taskBidDraftSchema }).strict(),
    z.object({ status: z.literal("declined") }).strict(),
    z.object({ status: z.literal("unavailable") }).strict(),
  ]),
}).strict();

export type TaskBidRequest = z.infer<typeof taskBidRequestSchema>;
export type TaskBidResponse = z.infer<typeof taskBidResponseSchema>;
const candidate = z.object({ id, name: z.string().min(1), role: z.string() }).strict();
export const taskBidCandidatesSchema = z.array(candidate);
export const agentBidResultSchema = z.object({ bid: taskBidSchema.nullable() }).strict();
export type TaskBidCandidate = z.infer<typeof candidate>;
