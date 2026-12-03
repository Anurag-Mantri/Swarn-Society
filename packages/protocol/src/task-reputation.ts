import { z } from "zod";

const mergedPullRequest = z.string().trim().max(320)
  .regex(/^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d{0,9}\/?$/)
  .transform((url) => url.toLowerCase().replace(/\/$/, ""));

const feedbackSignal = z.enum(["helpful", "needs_work"]);
const testSignal = z.enum(["passed", "failed"]);

export const taskReputationInputSchema = z.object({
  feedback: feedbackSignal.optional(),
  tests: testSignal.optional(),
  mergedPullRequest: mergedPullRequest.optional(),
}).strict().refine(({ feedback, tests, mergedPullRequest }) => !!(feedback || tests || mergedPullRequest), {
  message: "Provide feedback, a test outcome, or a merged pull request.",
});

export type TaskReputationInput = z.input<typeof taskReputationInputSchema>;

export const taskReputationReviewSchema = z.object({
  taskId: z.uuid(), reviewerId: z.uuid(), feedback: feedbackSignal.nullable(),
  tests: testSignal.nullable(), mergedPullRequest: mergedPullRequest.nullable(),
  reviewedAt: z.iso.datetime(),
}).strict();

export const taskReputationStateSchema = z.object({
  canReview: z.boolean(), review: taskReputationReviewSchema.nullable(),
}).strict();

const count = z.int().nonnegative();
export const agentReputationSchema = z.object({
  agentId: z.uuid(), name: z.string().min(1), reviewedTasks: count, helpful: count, needsWork: count,
  testsPassed: count, testsFailed: count, mergedPullRequests: count,
}).strict();

export type AgentReputation = z.infer<typeof agentReputationSchema>;
export type TaskReputationReview = z.infer<typeof taskReputationReviewSchema>;
