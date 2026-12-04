import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "./db/index.js";
import { channelRoleRestrictions, channels, memberRoles, members, roles, servers } from "./db/schema.js";
import { allPermissions, includesPermission, permissions } from "./permissions.js";

type PermissionQuery = Pick<typeof db, "select">;

async function effectivePermissions(
  serverId: string, userId: string, channelId?: string, database: PermissionQuery = db,
): Promise<number | null> {
  const serverRows = await database.select({ ownerId: servers.ownerId }).from(servers)
    .where(eq(servers.id, serverId)).limit(1);
  const server = serverRows[0];
  if (!server) return null;
  if (server.ownerId === userId) return allPermissions;

  const assignments = await database.select({ granted: roles.permissions, denied: channelRoleRestrictions.denied })
    .from(memberRoles)
    .innerJoin(members, and(
      eq(members.serverId, memberRoles.serverId),
      eq(members.userId, memberRoles.userId),
    ))
    .innerJoin(roles, eq(memberRoles.roleId, roles.id))
    .leftJoin(channelRoleRestrictions, channelId
      ? and(eq(channelRoleRestrictions.roleId, roles.id), eq(channelRoleRestrictions.channelId, channelId))
      : sql`false`)
    .where(and(
      eq(memberRoles.serverId, serverId),
      eq(memberRoles.userId, userId),
      eq(roles.serverId, serverId), ne(roles.name, "Owner"),
    ));
  const grants = assignments.reduce((combined, assignment) => combined | assignment.granted, 0);
  const denials = assignments.reduce((combined, assignment) => combined | (assignment.denied ?? 0), 0);
  return grants & ~denials;
}

// Lock the grant sources until the delegated write commits. A concurrent revocation
// either finishes first or waits for the already-authorized write.
export async function lockGrantPermissions(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], serverId: string, userId: string) {
  const [workspace] = await tx.select({ owner: servers.ownerId }).from(servers).where(eq(servers.id, serverId)).for("share");
  if (!workspace) return 0;
  if (workspace.owner === userId) return allPermissions;
  const rows = await tx.select({ mask: roles.permissions }).from(memberRoles)
    .innerJoin(members, and(eq(members.serverId, memberRoles.serverId), eq(members.userId, memberRoles.userId)))
    .innerJoin(roles, and(eq(roles.id, memberRoles.roleId), eq(roles.serverId, memberRoles.serverId)))
    .where(and(eq(memberRoles.serverId, serverId), eq(memberRoles.userId, userId), ne(roles.name, "Owner")))
    .for("share");
  return rows.reduce((mask, row) => mask | row.mask, 0);
}

export function serverPermissionMask(serverId: string, userId: string) {
  return effectivePermissions(serverId, userId);
}

export async function hasServerPermission(
  serverId: string, userId: string, permission: number, database?: PermissionQuery,
): Promise<boolean> {
  const grants = await effectivePermissions(serverId, userId, undefined, database);
  return grants !== null && includesPermission(grants, permission);
}

export async function hasChannelPermission(
  channel: { id: string; serverId: string }, userId: string, permission: number, database?: PermissionQuery,
): Promise<boolean> {
  const grants = await effectivePermissions(channel.serverId, userId, channel.id, database);
  return grants !== null && includesPermission(grants, permissions.readMessages | permission);
}

export async function readableChannelIds(serverId: string, userId: string, database: PermissionQuery = db): Promise<string[]> {
  const candidates = await database.select({ id: channels.id, serverId: channels.serverId }).from(channels)
    .where(eq(channels.serverId, serverId));
  const allowed: string[] = [];
  for (const channel of candidates) {
    if (await hasChannelPermission(channel, userId, permissions.readMessages, database)) allowed.push(channel.id);
  }
  return allowed;
}
