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
const fields = z.object({ id, requestedBy: id, startedAt: z.iso.datetime() });
const finished = z.iso.datetime();
export const taskRunSchema = z.discriminatedUnion("status", [
  fields.extend({ status: z.literal("running"), finishedAt: z.null(), output: z.null(), error: z.null() }),
  fields.extend({ status: z.literal("succeeded"), finishedAt: finished, output: z.string().min(1).max(8000), error: z.null() }),
  fields.extend({ status: z.literal("failed"), finishedAt: finished, output: z.null(), error: z.string().min(1).max(1000) }),
  fields.extend({ status: z.literal("cancelled"), finishedAt: finished, output: z.null(), error: z.null() }),
]);
export const taskRunListSchema = z.object({ runs: z.array(taskRunSchema).max(10) });
export type TaskRun = z.infer<typeof taskRunSchema>;
export type TaskRunStatus = TaskRun["status"];
