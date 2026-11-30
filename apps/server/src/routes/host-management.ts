import { createAgentSchema, createHostSchema } from "@swarmroom/protocol";
import { and, eq, ne } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { hasServerPermission } from "../channel-access.js";
import { db } from "../db/index.js";
import { agents, agentHosts, hosts, members } from "../db/schema.js";
import { permissions } from "../permissions.js";
import { createSecret, hashSecret } from "../security.js";

type Options = { disconnect: (hostId: string, reason: string) => void };

const hostAssignmentInputSchema = z.object({
  hostId: z.string().uuid(),
  priority: z.number().int().min(0).max(10_000).default(100),
}).strict();

export const hostManagementRoutes: FastifyPluginAsync<Options> = async (app, { disconnect }) => {
  app.post("/api/servers/:serverId/agents", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = request.params as { serverId: string };
    if (!await hasServerPermission(params.serverId, user.id, permissions.manageAgents)) {
      return reply.code(403).send({ error: "Not allowed to manage agents" });
    }
    const body = createAgentSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Provide an agent name and an optional role." });
    const inserted = await db.insert(agents).values({
      serverId: params.serverId,
      ownerId: user.id,
      name: body.data.name,
      role: body.data.role || "teammate",
    }).returning();
    return reply.code(201).send(inserted[0]);
  });

  app.post("/api/agents/:agentId/hosts", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = request.params as { agentId: string };
    const parsed = hostAssignmentInputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid host assignment" });
    const agentRows = await db.select().from(agents).where(eq(agents.id, params.agentId)).limit(1);
    const agent = agentRows[0];
    if (!agent) return reply.code(404).send({ error: "Agent not found" });
    if (agent.ownerId !== user.id && !await hasServerPermission(agent.serverId, user.id, permissions.manageAgents)) {
      return reply.code(403).send({ error: "Not allowed to manage this agent's hosts" });
    }
    const hostRows = await db.select().from(hosts).where(eq(hosts.id, parsed.data.hostId)).limit(1);
    const host = hostRows[0];
    if (!host || host.status === "revoked") return reply.code(404).send({ error: "Host not found" });
    const hostMembership = await db.select({ userId: members.userId }).from(members)
      .where(and(eq(members.serverId, agent.serverId), eq(members.userId, host.ownerId))).limit(1);
    if (!hostMembership[0]) return reply.code(400).send({ error: "Host owner must belong to the agent's server" });
    await db.insert(agentHosts).values({
      agentId: agent.id,
      hostId: host.id,
      priority: parsed.data.priority,
      enabled: true,
    }).onConflictDoUpdate({
      target: [agentHosts.agentId, agentHosts.hostId],
      set: { priority: parsed.data.priority, enabled: true },
    });
    return reply.code(201).send({ agentId: agent.id, hostId: host.id, priority: parsed.data.priority });
  });

  app.post("/api/hosts", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const body = createHostSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Provide a valid machine name." });
    const token = createSecret();
    const inserted = await db.insert(hosts).values({
      ownerId: user.id,
      machineLabel: body.data.machine,
      tokenHash: hashSecret(token),
    }).returning();
    const host = inserted[0];
    if (!host) return reply.code(500).send({ error: "Could not register host" });
    return reply.code(201).header("Cache-Control", "no-store").send({ id: host.id, machine: host.machineLabel, token });
  });

  app.get("/api/hosts", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const rows = await db.select({
      id: hosts.id,
      machine: hosts.machineLabel,
      status: hosts.status,
      lastSeenAt: hosts.lastSeenAt,
    }).from(hosts).where(eq(hosts.ownerId, user.id)).orderBy(hosts.machineLabel, hosts.id);
    return reply.header("Cache-Control", "no-store").send(rows);
  });

  app.delete("/api/hosts/:hostId", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = request.params as { hostId: string };
    const revoked = await db.update(hosts).set({ status: "revoked", lastSeenAt: null, connectionId: null })
      .where(and(eq(hosts.id, params.hostId), eq(hosts.ownerId, user.id)))
      .returning({ id: hosts.id });
    if (!revoked[0]) return reply.code(404).send({ error: "Host not found" });
    disconnect(revoked[0].id, "Host revoked");
    return reply.send({ ok: true });
  });

  app.post("/api/hosts/:hostId/rotate", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = request.params as { hostId: string };
    const ownedHost = await db.select({ id: hosts.id, status: hosts.status, tokenHash: hosts.tokenHash }).from(hosts)
      .where(and(eq(hosts.id, params.hostId), eq(hosts.ownerId, user.id))).limit(1);
    if (!ownedHost[0]) return reply.code(404).send({ error: "Host not found" });
    if (ownedHost[0].status === "revoked") {
      return reply.code(409).send({ error: "A revoked host cannot be rotated" });
    }
    const token = createSecret();
    const rotated = await db.update(hosts).set({
      tokenHash: hashSecret(token),
      status: "offline",
      lastSeenAt: null,
      connectionId: null,
    }).where(and(
      eq(hosts.id, params.hostId),
      eq(hosts.ownerId, user.id),
      eq(hosts.tokenHash, ownedHost[0].tokenHash),
      ne(hosts.status, "revoked"),
    )).returning({ id: hosts.id });
    if (!rotated[0]) return reply.code(409).send({ error: "Host is no longer active" });
    disconnect(rotated[0].id, "Host token rotated");
    return reply.header("Cache-Control", "no-store").send({ id: rotated[0].id, token });
  });
};
