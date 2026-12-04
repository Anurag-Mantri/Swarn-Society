import { and, eq } from "drizzle-orm";
import { lockGrantPermissions } from "../channel-access.js";
import { db } from "../db/index.js";
import { memberRoles, members, roles, servers, users } from "../db/schema.js";
import { includesPermission, permissions } from "../permissions.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Scope = { serverId: string; actorId: string };

async function lockWorkspace(transaction: Transaction, serverId: string) {
  // Serialize mutations so an in-flight grant cannot outlive revocation of its caller's authority.
  const [workspace] = await transaction.select({ ownerId: servers.ownerId }).from(servers)
    .where(eq(servers.id, serverId)).for("no key update");
  return workspace;
}

export function createWorkspaceRole({ serverId, actorId }: Scope, input: { name: string; permissions: number }) {
  return db.transaction(async (transaction) => {
    const workspace = await lockWorkspace(transaction, serverId);
    const grants = workspace && await lockGrantPermissions(transaction, serverId, actorId);
    if (grants == null || !includesPermission(grants, permissions.manageRoles)) {
      return { status: 403, error: "Not allowed to manage server roles" } as const;
    }
    if (!includesPermission(grants, input.permissions)) {
      return { status: 403, error: "Choose permissions you hold in this workspace." } as const;
    }
    const [role] = await transaction.insert(roles).values({ serverId, ...input }).returning();
    if (!role) throw new Error("Could not create workspace role");
    return { status: 201, role } as const;
  });
}

export function grantWorkspaceRole({ serverId, actorId }: Scope, input: { userId: string; roleId?: string }) {
  return db.transaction(async (transaction) => {
    const workspace = await lockWorkspace(transaction, serverId);
    const grants = workspace && await lockGrantPermissions(transaction, serverId, actorId);
    if (grants == null || !includesPermission(grants, permissions.manageMembers)) {
      return { status: 403, error: "Not allowed to manage server members" } as const;
    }
    if (input.roleId && !includesPermission(grants, permissions.manageRoles)) {
      return { status: 403, error: "Managing roles is required to assign a role" } as const;
    }
    const [role] = await transaction.select().from(roles).where(and(
      eq(roles.serverId, serverId), input.roleId ? eq(roles.id, input.roleId) : eq(roles.name, "Member"),
    )).limit(1).for("share");
    if (!role) return { status: 404, error: "Role not found" } as const;
    if (role.name === "Owner" || !includesPermission(grants, role.permissions)) {
      return { status: 403, error: "Choose an assignable role whose permissions you hold in this workspace." } as const;
    }
    const [recipient] = await transaction.select({ id: users.id }).from(users)
      .where(eq(users.id, input.userId)).limit(1).for("key share");
    if (!recipient) return { status: 404, error: "User not found" } as const;

    await transaction.insert(members).values({ serverId, userId: recipient.id }).onConflictDoNothing();
    await transaction.insert(memberRoles).values({ serverId, userId: recipient.id, roleId: role.id }).onConflictDoNothing();
    return { status: 201, grant: { userId: recipient.id, roleId: role.id } } as const;
  });
}

export function revokeWorkspaceRole({ serverId, actorId }: Scope, input: { userId: string; roleId: string }) {
  return db.transaction(async (transaction) => {
    const workspace = await lockWorkspace(transaction, serverId);
    if (workspace?.ownerId !== actorId) {
      return { status: 403, error: "Only the workspace owner can revoke role grants." } as const;
    }
    const [role] = await transaction.select({ name: roles.name }).from(roles)
      .where(and(eq(roles.serverId, serverId), eq(roles.id, input.roleId))).limit(1).for("share");
    if (!role) return { status: 404, error: "Role not found" } as const;
    if (role.name === "Owner") {
      return { status: 403, error: "The workspace owner role is reserved." } as const;
    }
    const [removed] = await transaction.delete(memberRoles).where(and(
      eq(memberRoles.serverId, serverId), eq(memberRoles.userId, input.userId), eq(memberRoles.roleId, input.roleId),
    )).returning({ roleId: memberRoles.roleId });
    return { status: 204, changed: Boolean(removed) } as const;
  });
}
