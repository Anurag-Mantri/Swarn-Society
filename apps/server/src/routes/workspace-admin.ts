import { createChannelSchema, workspaceAccountIdSchema } from "@swarmroom/protocol";
import { and, eq } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { hasServerPermission } from "../channel-access.js";
import { db } from "../db/index.js";
import { channels, memberRoles, members, roles, servers } from "../db/schema.js";
import { allPermissions, defaultMemberPermissions, permissions } from "../permissions.js";

import { createWorkspaceRole, grantWorkspaceRole, revokeWorkspaceRole } from "../workspaces/role-grants.js";

const roleInputSchema = z.object({
  name: z.string().trim().min(1).max(100).refine((name) => !["member", "owner"].includes(name.toLowerCase())),
  permissions: z.number().int().nonnegative().max(allPermissions),
}).strict();

const workspaceParams = z.object({ serverId: workspaceAccountIdSchema }).strict();

const memberInputSchema = z.object({
  userId: z.string().uuid(),
  roleId: z.string().uuid().optional(),
}).strict();

const revokeParams = workspaceParams.extend({
  userId: workspaceAccountIdSchema,
  roleId: workspaceAccountIdSchema,
});

type Options = { onRoleRevoked: (serverId: string, userId: string) => void };

export const workspaceAdminRoutes: FastifyPluginAsync<Options> = async (app, { onRoleRevoked }) => {
  app.post("/api/servers", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const parsed = z.object({ name: z.string().trim().min(1) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Provide a workspace name." });
    const name = parsed.data.name;
    const server = await db.transaction(async (transaction) => {
      const inserted = await transaction.insert(servers).values({
        name,
        ownerId: user.id,
      }).returning();
      const created = inserted[0];
      if (!created) return null;
      await transaction.insert(members).values({ serverId: created.id, userId: user.id });
      const insertedRoles = await transaction.insert(roles).values([
        { serverId: created.id, name: "Member", permissions: defaultMemberPermissions },
        { serverId: created.id, name: "Owner", permissions: allPermissions },
      ]).returning();
      const ownerRole = insertedRoles.find((role) => role.name === "Owner");
      if (!ownerRole) throw new Error("Could not create owner role");
      await transaction.insert(memberRoles).values({
        serverId: created.id,
        userId: user.id,
        roleId: ownerRole.id,
      });
      return created;
    });
    if (!server) return reply.code(500).send({ error: "Could not create server" });
    return reply.code(201).send(server);
  });

  app.get("/api/servers/:serverId/roles", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = request.params as { serverId: string };
    if (!await hasServerPermission(params.serverId, user.id, permissions.readMessages)) {
      return reply.code(403).send({ error: "Not allowed to view server roles" });
    }
    const rows = await db.select({ id: roles.id, name: roles.name, permissions: roles.permissions })
      .from(roles).where(eq(roles.serverId, params.serverId));
    return reply.send(rows);
  });

  app.post("/api/servers/:serverId/roles", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Provide a valid workspace ID." });
    const parsed = roleInputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid role" });
    const result = await createWorkspaceRole({ ...params.data, actorId: user.id }, parsed.data);
    if ("error" in result) return reply.code(result.status).send({ error: result.error });
    return reply.code(result.status).send(result.role);
  });

  app.post("/api/servers/:serverId/members", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Provide a valid workspace ID." });
    const parsed = memberInputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid member" });
    const result = await grantWorkspaceRole({ ...params.data, actorId: user.id }, parsed.data);
    if ("error" in result) return reply.code(result.status).send({ error: result.error });
    return reply.code(result.status).send(result.grant);
  });

  app.delete("/api/servers/:serverId/members/:userId/roles/:roleId", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = revokeParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Provide valid workspace, account, and role IDs." });
    const { serverId, userId, roleId } = params.data;
    const result = await revokeWorkspaceRole({ serverId, actorId: user.id }, { userId, roleId });
    if ("error" in result) return reply.code(result.status).send({ error: result.error });
    if (result.changed) onRoleRevoked(serverId, userId);
    return reply.code(result.status).send();
  });

  app.post("/api/servers/:serverId/channels", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = request.params as { serverId: string };
    if (!await hasServerPermission(params.serverId, user.id, permissions.manageChannels)) {
      return reply.code(403).send({ error: "Not allowed to manage channels" });
    }
    const parsed = createChannelSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Provide a channel name and a valid kind (text, voice, or task)." });
    }
    const inserted = await db.insert(channels).values({
      serverId: params.serverId,
      ...parsed.data,
    }).returning();
    return reply.code(201).send(inserted[0]);
  });
};
