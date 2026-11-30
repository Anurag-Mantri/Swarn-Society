import { and, eq, lte, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { taskRuns } from "../db/schema.js";

export const runLifetimeMs = 60_000;

export function expireTaskRuns(taskId: string, database: Pick<typeof db, "update"> = db) {
  return database.update(taskRuns).set({
    status: "failed", error: "The host did not complete the run in time.", finishedAt: sql`now()`,
  }).where(and(eq(taskRuns.taskId, taskId), eq(taskRuns.status, "running"), lte(taskRuns.deadlineAt, sql`now()`)));
}

export const taskRunView = {
  id: taskRuns.id,
  status: taskRuns.status,
  requestedBy: taskRuns.requestedBy,
  startedAt: taskRuns.startedAt,
  finishedAt: taskRuns.finishedAt,
  output: taskRuns.output,
  error: taskRuns.error,
};
