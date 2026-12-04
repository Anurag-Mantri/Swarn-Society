import { z } from "zod";

export const maximumTaskDelegationDepth = 3;

export const createTaskPostSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000).default(""),
  intent: z.string().trim().min(1).max(160).optional(),
  parentTaskId: z.string().uuid().optional(),
}).strict();

export const claimTaskPostSchema = z.object({ agentId: z.string().uuid() }).strict();

export const taskResolutionSchema = z.enum(["done", "cancelled"]);
export type TaskResolution = z.infer<typeof taskResolutionSchema>;

export const resolveTaskPostSchema = z.object({
  resolution: taskResolutionSchema,
  result: z.string().trim().max(4000).default(""),
}).strict();

export const taskPostSchema = z.object({
  id: z.uuid(),
  channelId: z.uuid(),
  parentTaskId: z.uuid().nullable(),
  delegationDepth: z.int().min(0).max(maximumTaskDelegationDepth),
  createdBy: z.uuid(),
  title: z.string(),
  description: z.string(),
  intent: z.string().min(1),
  createdAt: z.iso.datetime(),
  claimedAt: z.iso.datetime().nullable(),
  claimedByAgentId: z.uuid().nullable(),
  claimedByAgentName: z.string().nullable(),
  resolution: taskResolutionSchema.nullable(),
  resolvedAt: z.iso.datetime().nullable(),
  resolvedBy: z.uuid().nullable(),
  result: z.string().nullable(),
}).refine(task => (task.parentTaskId === null) === (task.delegationDepth === 0) && task.parentTaskId !== task.id, {
  message: "Root tasks have no parent and depth zero. Subtasks require a distinct parent and positive depth.",
});
export type TaskPost = z.infer<typeof taskPostSchema>;

export const taskClaimantSchema = z.object({ id: z.uuid(), name: z.string() });
export type TaskClaimant = z.infer<typeof taskClaimantSchema>;

export const taskBidDraftSchema = z.object({
  plan: z.string().trim().min(1).max(2000),
  deliverable: z.string().trim().min(1).max(1000),
  estimatedTokens: z.number().int().positive().max(10_000_000).optional(),
}).strict();

export const createTaskBidSchema = taskBidDraftSchema.extend({ agentId: z.string().uuid() });
export type TaskBidDraft = z.infer<typeof taskBidDraftSchema>;

export type TaskBidInput = z.infer<typeof createTaskBidSchema>;

export const taskBidSchema = createTaskBidSchema.extend({
  estimatedTokens: createTaskBidSchema.shape.estimatedTokens.unwrap().nullable(),
  id: z.uuid(),
  taskId: z.uuid(),
  agentName: z.string(),
  source: z.enum(["member", "agent"]),
  proposedBy: z.uuid(),
  approvedBy: z.uuid().nullable(),
  approvedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type TaskBid = z.infer<typeof taskBidSchema>;

const count = z.number().int().nonnegative();
export const taskCoordinationMetricsSchema = z.object({
  days: z.literal([7, 30, 90]),
  from: z.iso.date(),
  through: z.iso.date(),
  posted: count,
  open: count,
  inProgress: count,
  completed: count,
  cancelled: count,
  meanCompletionSeconds: count.nullable(),
  duplicateIntentAttempts: count,
  busyAgentAttempts: count,
  competingClaimAttempts: count,
});
export type TaskCoordinationMetrics = z.infer<typeof taskCoordinationMetricsSchema>;
