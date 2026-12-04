import { and, eq, inArray, ne, or } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { hasServerPermission } from "../channel-access.js";
import { db } from "../db/index.js";
import { agents, agentHosts, hosts, members } from "../db/schema.js";
import { permissions } from "../permissions.js";

const workspaceParams = z.object({ serverId: z.string().uuid() });
const agentParams = z.object({ agentId: z.string().uuid() });
type Options = {
  isReady: (hostId: string, tokenHash: string, connectionId: string | null, agentName: string) => boolean;
};

export const agentDirectoryRoutes: FastifyPluginAsync<Options> = async (app, { isReady }) => {
  app.get("/api/servers/:serverId/agents", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Provide a valid workspace ID." });
    const { serverId } = params.data;
    if (!await hasServerPermission(serverId, user.id, permissions.readMessages)) {
      return reply.code(403).send({ error: "You cannot view this workspace's agents." });
    }
    const manageable = await hasServerPermission(serverId, user.id, permissions.manageAgents);
    const definitions = await db.select({
      id: agents.id, ownerId: agents.ownerId, name: agents.name, role: agents.role,
    }).from(agents).where(and(
      eq(agents.serverId, serverId),
      manageable ? undefined : or(eq(agents.visibility, "server"), eq(agents.ownerId, user.id)),
    )).orderBy(agents.name, agents.id);
    if (!definitions.length) return reply.header("Cache-Control", "no-store").send([]);

    const assignments = await db.select({
      agentId: agentHosts.agentId, name: agents.name, hostId: hosts.id, tokenHash: hosts.tokenHash, connectionId: hosts.connectionId,
    }).from(agentHosts)
      .innerJoin(agents, eq(agents.id, agentHosts.agentId))
      .innerJoin(hosts, and(eq(hosts.id, agentHosts.hostId), eq(hosts.status, "online")))
      .innerJoin(members, and(eq(members.serverId, agents.serverId), eq(members.userId, hosts.ownerId)))
      .where(and(inArray(agentHosts.agentId, definitions.map(({ id }) => id)), eq(agentHosts.enabled, true)));
    const counts = new Map<string, number>();
    for (const assignment of assignments) {
      const { agentId, hostId, tokenHash, connectionId, name } = assignment;
      if (isReady(hostId, tokenHash, connectionId, name)) counts.set(agentId, (counts.get(agentId) ?? 0) + 1);
    }
    return reply.header("Cache-Control", "no-store").send(definitions.map((definition) => ({
      ...definition, connectedHosts: counts.get(definition.id) ?? 0,
    })));
  });

  app.get("/api/agents/:agentId/hosts", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = agentParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Provide a valid agent ID." });
    const [agent] = await db.select().from(agents).where(eq(agents.id, params.data.agentId)).limit(1);
    if (!agent) return reply.code(404).send({ error: "Agent unavailable." });
    const manager = await hasServerPermission(agent.serverId, user.id, permissions.manageAgents);
    if (!manager && agent.ownerId !== user.id) return reply.code(403).send({ error: "You cannot manage this agent's hosts." });

    const rows = await db.select({
      id: hosts.id, machine: hosts.machineLabel, status: hosts.status, tokenHash: hosts.tokenHash, connectionId: hosts.connectionId,
      priority: agentHosts.priority, enabled: agentHosts.enabled,
    }).from(hosts).innerJoin(members, and(eq(members.serverId, agent.serverId), eq(members.userId, hosts.ownerId)))
      .leftJoin(agentHosts, and(eq(agentHosts.hostId, hosts.id), eq(agentHosts.agentId, agent.id)))
      .where(and(ne(hosts.status, "revoked"), manager ? undefined : eq(hosts.ownerId, user.id)))
      .orderBy(agentHosts.priority, hosts.machineLabel, hosts.id);
    return reply.header("Cache-Control", "no-store").send(rows.map(({ id, machine, status, tokenHash, connectionId, priority, enabled }) => ({
      id, machine, priority,
      ready: !!enabled && status === "online" && isReady(id, tokenHash, connectionId, agent.name),
    })));
  });
};
