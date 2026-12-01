import { createChannelSchema, workspaceAccountIdSchema } from "@swarmroom/protocol";
import { and, eq } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { hasServerPermission, serverPermissionMask } from "../channel-access.js";
import { db } from "../db/index.js";
import { channels, memberRoles, members, roles, servers, users } from "../db/schema.js";
import { allPermissions, defaultMemberPermissions, includesPermission, permissions } from "../permissions.js";

const roleInputSchema = z.object({
  name: z.string().trim().min(1).max(100).refine((name) => !["member", "owner"].includes(name.toLowerCase())),
  permissions: z.number().int().nonnegative().max(allPermissions),
}).strict();

const workspaceParams = z.object({ serverId: workspaceAccountIdSchema }).strict();

const memberInputSchema = z.object({
  userId: z.string().uuid(),
  roleId: z.string().uuid().optional(),
}).strict();

export const workspaceAdminRoutes: FastifyPluginAsync = async (app) => {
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
    const { serverId } = params.data;
    const grants = await serverPermissionMask(serverId, user.id);
    if (grants === null || !includesPermission(grants, permissions.manageRoles)) {
      return reply.code(403).send({ error: "Not allowed to manage server roles" });
    }
    const parsed = roleInputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid role" });
    if (!includesPermission(grants, parsed.data.permissions)) {
      return reply.code(403).send({ error: "Choose permissions you hold in this workspace." });
    }
    const inserted = await db.insert(roles).values({
      serverId,
      name: parsed.data.name,
      permissions: parsed.data.permissions,
    }).returning({ id: roles.id, serverId: roles.serverId, name: roles.name, permissions: roles.permissions });
    return reply.code(201).send(inserted[0]);
  });

  app.post("/api/servers/:serverId/members", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Provide a valid workspace ID." });
    const { serverId } = params.data;
    const grants = await serverPermissionMask(serverId, user.id);
    if (grants === null || !includesPermission(grants, permissions.manageMembers)) {
      return reply.code(403).send({ error: "Not allowed to manage server members" });
    }
    const parsed = memberInputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid member" });
    if (parsed.data.roleId && !includesPermission(grants, permissions.manageRoles)) {
      return reply.code(403).send({ error: "Managing roles is required to assign a role" });
    }
    const roleRows = parsed.data.roleId
      ? await db.select().from(roles).where(and(eq(roles.id, parsed.data.roleId), eq(roles.serverId, serverId))).limit(1)
      : await db.select().from(roles).where(and(eq(roles.serverId, serverId), eq(roles.name, "Member"))).limit(1);
    const role = roleRows[0];
    if (!role) return reply.code(404).send({ error: "Role not found" });
    if (role.name === "Owner" || !includesPermission(grants, role.permissions)) {
      return reply.code(403).send({ error: "Choose an assignable role whose permissions you hold in this workspace." });
    }
    const existingUser = await db.select({ id: users.id }).from(users).where(eq(users.id, parsed.data.userId)).limit(1);
    if (!existingUser[0]) return reply.code(404).send({ error: "User not found" });
    await db.transaction(async (transaction) => {
      await transaction.insert(members).values({ serverId, userId: parsed.data.userId }).onConflictDoNothing();
      await transaction.insert(memberRoles).values({
        serverId,
        userId: parsed.data.userId,
        roleId: role.id,
      }).onConflictDoNothing();
    });
    return reply.code(201).send({ userId: parsed.data.userId, roleId: role.id });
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
