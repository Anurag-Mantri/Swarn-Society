import type { WorkspaceMember } from "@swarmroom/protocol";
import { and, eq } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { hasServerPermission, serverPermissionMask } from "../channel-access.js";
import { db } from "../db/index.js";
import { channels, memberRoles, members, roles, users } from "../db/schema.js";
import { includesPermission, permissions } from "../permissions.js";

const paramsSchema = z.object({ serverId: z.string().uuid() });

export const workspaceAccessRoutes: FastifyPluginAsync = async (app) => {
  app.get("/api/servers/:serverId/access", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Provide a valid workspace ID." });
    const { serverId } = params.data;
    const grants = await serverPermissionMask(serverId, user.id);
    if (grants === null || !includesPermission(grants, permissions.readMessages)) {
      return reply.code(403).send({ error: "You cannot view this workspace's access settings." });
    }
    const editableChannels = includesPermission(grants, permissions.manageRoles | permissions.manageChannels)
      ? await db.select({ id: channels.id, name: channels.name, kind: channels.kind }).from(channels)
        .where(eq(channels.serverId, serverId)).orderBy(channels.position, channels.name, channels.id)
      : [];
    return reply.header("Cache-Control", "no-store").send({ permissions: grants, channels: editableChannels });
  });

  app.get("/api/servers/:serverId/members", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Provide a valid workspace ID." });
    const { serverId } = params.data;
    if (!await hasServerPermission(serverId, user.id, permissions.manageMembers)) {
      return reply.code(403).send({ error: "You cannot view the member directory for this workspace." });
    }
    const rows = await db.select({ id: users.id, handle: users.handle, roleId: roles.id }).from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .leftJoin(memberRoles, and(eq(memberRoles.serverId, members.serverId), eq(memberRoles.userId, members.userId)))
      .leftJoin(roles, and(eq(roles.serverId, members.serverId), eq(roles.id, memberRoles.roleId)))
      .where(eq(members.serverId, serverId)).orderBy(users.handle, users.id, roles.name, roles.id);
    const directory = new Map<string, WorkspaceMember>();
    for (const { id, handle, roleId } of rows) {
      let member = directory.get(id);
      if (!member) {
        member = { id, handle, roleIds: [] };
        directory.set(id, member);
      }
      if (roleId) member.roleIds.push(roleId);
    }
    return reply.header("Cache-Control", "no-store").send([...directory.values()]);
  });
};
