import { createChannelSchema } from "@swarmroom/protocol";
import { and, eq } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { hasServerPermission, lockGrantPermissions } from "../channel-access.js";
import { db } from "../db/index.js";
import { channels, memberRoles, members, roles, servers, users } from "../db/schema.js";
import { allPermissions, defaultMemberPermissions, includesPermission, permissions } from "../permissions.js";

const roleInputSchema = z.object({
  name: z.string().trim().min(1).max(100).refine((name) => !["member", "owner"].includes(name.toLowerCase())),
  permissions: z.number().int().nonnegative().max(allPermissions),
}).strict();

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
    const params = z.object({ serverId: z.uuid() }).safeParse(request.params);
    const parsed = roleInputSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return reply.code(400).send({ error: "Invalid workspace or role" });
    const { serverId } = params.data;
    const role = await db.transaction(async tx => {
      const grants = await lockGrantPermissions(tx, serverId, user.id);
      if (!includesPermission(grants, permissions.manageRoles | parsed.data.permissions)) return null;
      const [created] = await tx.insert(roles).values({ serverId, ...parsed.data })
        .returning({ id: roles.id, serverId: roles.serverId, name: roles.name, permissions: roles.permissions });
      return created;
    });
    if (!role) return reply.code(403).send({ error: "Choose permissions you hold in this workspace." });
    return reply.code(201).send(role);
  });

  app.post("/api/servers/:serverId/members", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = z.object({ serverId: z.uuid() }).safeParse(request.params);
    const parsed = memberInputSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return reply.code(400).send({ error: "Invalid workspace or member" });
    const { serverId } = params.data;
    const { userId, roleId } = parsed.data;
    const result = await db.transaction(async tx => {
      const grants = await lockGrantPermissions(tx, serverId, user.id);
      const required = permissions.manageMembers | (roleId ? permissions.manageRoles : 0);
      if (!includesPermission(grants, required)) return { status: 403, body: { error: "Member management permission is required." } };
      const [role] = await tx.select().from(roles).where(and(eq(roles.serverId, serverId),
        roleId ? eq(roles.id, roleId) : eq(roles.name, "Member"))).for("share");
      if (!role) return { status: 404, body: { error: "Role not found" } };
      if (role.name === "Owner" || !includesPermission(grants, role.permissions)) {
        return { status: 403, body: { error: "Choose a non-owner role within your permissions." } };
      }
      const [recipient] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("key share");
      if (!recipient) return { status: 404, body: { error: "User not found" } };
      await tx.insert(members).values({ serverId, userId }).onConflictDoNothing();
      await tx.insert(memberRoles).values({ serverId, userId, roleId: role.id }).onConflictDoNothing();
      return { status: 201, body: { userId, roleId: role.id } };
    });
    return reply.code(result.status).send(result.body);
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
