import { containsKnownSecret, startTaskRunSchema, type TaskRunCancel, type TaskRunRequest, type TaskRunResponse } from "@swarmroom/protocol";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { hasChannelPermission } from "../channel-access.js";
import { db } from "../db/index.js";
import { agentHosts, agents, hosts, members, taskPosts, taskRuns } from "../db/schema.js";
import type { HostRequestBroker, HostRequestConnection } from "../hosts/request-broker.js";
import { permissions } from "../permissions.js";
import { taskChannel, taskPostParams } from "../task-channel-access.js";
import { expireTaskRuns, runLifetimeMs, taskRunView } from "../tasks/runs.js";

type Frame = TaskRunRequest | TaskRunCancel;
type Options = {
  broker: HostRequestBroker<Frame, TaskRunResponse["result"]>;
  findHost: (hostId: string, tokenHash: string, connectionId: string | null, name: string) => HostRequestConnection<Frame> | undefined;
};
const path = "/api/channels/:channelId/tasks/:taskId/runs";
const cancelParams = taskPostParams.extend({ runId: z.string().uuid() });

async function runAccess(request: FastifyRequest, reply: FastifyReply, required: number) {
  const access = await taskChannel(request, reply, required);
  if (!access) return;
  const params = taskPostParams.safeParse(request.params);
  if (!params.success) {
    await reply.code(400).send({ error: "Provide a valid task ID." });
    return;
  }
  const [task] = await db.select({
    id: taskPosts.id, title: taskPosts.title, description: taskPosts.description, createdBy: taskPosts.createdBy,
    resolution: taskPosts.resolution, agentId: agents.id, agentName: agents.name, agentOwner: agents.ownerId,
  }).from(taskPosts).leftJoin(agents, and(eq(agents.id, taskPosts.claimedByAgentId), eq(agents.serverId, access.channel.serverId)))
    .where(and(eq(taskPosts.id, params.data.taskId), eq(taskPosts.channelId, access.channel.id))).limit(1);
  if (!task) {
    await reply.code(404).send({ error: "Task not found in this channel." });
    return;
  }
  return { ...access, task };
}

export const taskRunRoutes: FastifyPluginAsync<Options> = async (app, { broker, findHost }) => {
  const active = new Map<string, HostRequestConnection<Frame>>();

  app.get(path, async (request, reply) => {
    const access = await runAccess(request, reply, permissions.readMessages);
    if (!access) return;
    await expireTaskRuns(access.task.id);
    const runs = await db.select(taskRunView).from(taskRuns).where(eq(taskRuns.taskId, access.task.id))
      .orderBy(desc(taskRuns.startedAt), desc(taskRuns.id)).limit(10);
    return reply.header("Cache-Control", "no-store").send({ runs });
  });

  app.post(path, { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    const access = await runAccess(request, reply, permissions.sendMessages | permissions.invokeAgents);
    if (!access) return;
    const { task, user, channel } = access;
    if (task.createdBy !== user.id && task.agentOwner !== user.id) {
      return reply.code(403).send({ error: "Only the task author or assigned agent owner can start a run." });
    }
    const body = startTaskRunSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Provide a valid run request ID." });
    const scope = and(eq(taskRuns.taskId, task.id), eq(taskRuns.requestId, body.data.requestId));
    await expireTaskRuns(task.id);
    const [existing] = await db.select(taskRunView).from(taskRuns).where(scope).limit(1);
    if (existing) {
      if (existing.requestedBy !== user.id) return reply.code(409).send({ error: "This run request ID belongs to another user." });
      return reply.header("Cache-Control", "no-store").send(existing);
    }
    if (task.resolution || !task.agentId || !task.agentName || !task.agentOwner) {
      return reply.code(409).send({ error: "Assign an agent to an open task before starting a run." });
    }
    if (containsKnownSecret(task.title) || containsKnownSecret(task.description)) {
      return reply.code(422).send({ error: "The task contains a blocked credential pattern." });
    }
    if (!await hasChannelPermission(channel, task.agentOwner, permissions.invokeAgents)) {
      return reply.code(403).send({ error: "The assigned agent owner cannot invoke agents in this channel." });
    }

    const candidates = await db.select({
      id: hosts.id, ownerId: hosts.ownerId, tokenHash: hosts.tokenHash, connectionId: hosts.connectionId,
    }).from(agentHosts).innerJoin(hosts, and(eq(hosts.id, agentHosts.hostId), eq(hosts.status, "online")))
      .innerJoin(members, and(eq(members.serverId, channel.serverId), eq(members.userId, hosts.ownerId)))
      .where(and(eq(agentHosts.agentId, task.agentId), eq(agentHosts.enabled, true)))
      .orderBy(agentHosts.priority, hosts.id);
    let chosen: { hostId: string; ownerId: string; tokenHash: string; connection: HostRequestConnection<Frame> } | undefined;
    for (const host of candidates) {
      const connection = findHost(host.id, host.tokenHash, host.connectionId, task.agentName);
      if (connection && await hasChannelPermission(channel, host.ownerId, permissions.readMessages)) {
        chosen = { hostId: host.id, ownerId: host.ownerId, tokenHash: host.tokenHash, connection };
        break;
      }
    }
    if (!chosen) return reply.code(503).send({ error: "The assigned agent has no available host that accepts task-board runs." });

    const { hostId, ownerId, tokenHash, connection } = chosen;
    const agentId = task.agentId;
    const result = await db.transaction(async (transaction) => {
      const [locked] = await transaction.select().from(taskPosts).where(eq(taskPosts.id, task.id)).for("update");
      if (!locked) return { status: 404, error: "Task unavailable." } as const;
      await expireTaskRuns(task.id, transaction);
      const [prior] = await transaction.select(taskRunView).from(taskRuns).where(scope).limit(1);
      if (prior) {
        if (prior.requestedBy !== user.id) return { status: 409, error: "This run request ID belongs to another user." } as const;
        return { status: 200, run: prior } as const;
      }
      if (locked.resolution || locked.claimedByAgentId !== agentId) {
        return { status: 409, error: "The task assignment changed. Refresh the task." } as const;
      }
      const [run] = await transaction.insert(taskRuns).values({
        taskId: task.id, agentId, hostId, requestedBy: user.id, requestId: body.data.requestId,
        deadlineAt: new Date(Date.now() + runLifetimeMs),
      }).onConflictDoNothing().returning(taskRunView);
      return run ? { status: 202, run } as const : { status: 409, error: "This task already has a running attempt." } as const;
    });
    if ("error" in result) return reply.code(result.status).send({ error: result.error });
    const { run } = result;
    const agentName = task.agentName;
    if (result.status === 202) {
      active.set(run.id, connection);
      void broker.request(connection, (requestId) => ({
        t: "task.run.request", requestId, runId: run.id, channelId: channel.id, requesterId: user.id,
        agent: agentName, title: task.title, description: task.description.slice(0, 1600),
      })).then(outcome => db.transaction(async tx => {
        let output: string | null = null;
        if (outcome?.status === "succeeded" && !containsKnownSecret(outcome.output)) {
          const [authorized] = await tx.select({ id: hosts.id }).from(agentHosts)
            .innerJoin(hosts, eq(hosts.id, agentHosts.hostId))
            .where(and(eq(agentHosts.agentId, agentId), eq(agentHosts.hostId, hostId), eq(agentHosts.enabled, true),
              eq(hosts.ownerId, ownerId), eq(hosts.status, "online"), eq(hosts.tokenHash, tokenHash),
              eq(hosts.connectionId, connection.connectionId))).for("share");
          if (authorized && await hasChannelPermission(channel, ownerId, permissions.readMessages, tx) &&
              await hasChannelPermission(channel, user.id, permissions.sendMessages | permissions.invokeAgents, tx) &&
              findHost(hostId, tokenHash, connection.connectionId, agentName)?.connectionId === connection.connectionId) {
            output = outcome.output;
          }
        }
        const error = output ? null : outcome?.status === "failed" && outcome.reason === "budget_limit"
          ? "The host token budget blocked this run." : "The host could not complete the run.";
        await tx.update(taskRuns).set({
          status: output ? "succeeded" : "failed", output, error, finishedAt: sql`now()`,
        }).where(and(eq(taskRuns.id, run.id), eq(taskRuns.status, "running"), gt(taskRuns.deadlineAt, sql`now()`)));
      })).catch(() => {
        app.log.warn({ runId: run.id }, "Could not store task run outcome");
      }).finally(() => active.delete(run.id));
    }
    return reply.code(result.status).header("Cache-Control", "no-store").send(run);
  });

  app.post(`${path}/:runId/cancel`, async (request, reply) => {
    const access = await runAccess(request, reply, permissions.sendMessages);
    if (!access) return;
    if (access.task.createdBy !== access.user.id && access.task.agentOwner !== access.user.id) {
      return reply.code(403).send({ error: "Only the task author or assigned agent owner can stop a run." });
    }
    const params = cancelParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Provide a valid run ID." });
    const runId = params.data.runId.toLowerCase();
    await expireTaskRuns(access.task.id);
    const [cancelled] = await db.update(taskRuns).set({ status: "cancelled", finishedAt: sql`now()` })
      .where(and(eq(taskRuns.id, runId), eq(taskRuns.taskId, access.task.id), eq(taskRuns.status, "running")))
      .returning(taskRunView);
    if (!cancelled) return reply.code(409).send({ error: "This run is no longer active." });
    try { active.get(runId)?.send({ t: "task.run.cancel", runId }); }
    catch { /* The connection may have closed during cancellation. */ }
    return reply.header("Cache-Control", "no-store").send(cancelled);
  });
};
