import { z } from "zod";

const id = z.string().uuid();
export const startTaskRunSchema = z.object({ requestId: id }).strict();

export const taskRunRequestSchema = z.object({
  t: z.literal("task.run.request"),
  requestId: id,
  runId: id,
  channelId: id,
  requesterId: id,
  agent: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(160),
  description: z.string().max(1600),
}).strict();
export const taskRunCancelSchema = z.object({ t: z.literal("task.run.cancel"), runId: id }).strict();
export const taskRunResponseSchema = z.object({
  t: z.literal("task.run.response"),
  requestId: id,
  result: z.discriminatedUnion("status", [
    z.object({ status: z.literal("succeeded"), output: z.string().trim().min(1).max(8000) }).strict(),
    z.object({ status: z.literal("failed"), reason: z.enum(["execution_failed", "budget_limit"]) }).strict(),
  ]),
}).strict();

export type TaskRunRequest = z.infer<typeof taskRunRequestSchema>;
export type TaskRunCancel = z.infer<typeof taskRunCancelSchema>;
export type TaskRunResponse = z.infer<typeof taskRunResponseSchema>;
export type TaskRunStatus = "running" | "succeeded" | "failed" | "cancelled";
export type TaskRun = {
  id: string;
  status: TaskRunStatus;
  requestedBy: string;
  startedAt: string;
  finishedAt: string | null;
  output: string | null;
  error: string | null;
};
