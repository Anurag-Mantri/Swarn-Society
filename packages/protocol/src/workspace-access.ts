import { z } from "zod";
import { channelKindSchema } from "./channel-kind.js";
import { channelRestrictionSchema } from "./channel-restrictions.js";

export const workspaceAccessChangedCode = 4003;

export const workspaceAccountIdSchema = z.string().uuid();

export const workspacePermissions = {
  readMessages: 1 << 0,
  sendMessages: 1 << 1,
  invokeAgents: 1 << 2,
  manageChannels: 1 << 3,
  manageAgents: 1 << 4,
  manageMembers: 1 << 5,
  manageRoles: 1 << 6,
} as const;

const mask = z.int().min(0).max(Object.values(workspacePermissions).reduce((a, b) => a | b, 0));
export const workspaceAccessSchema = z.object({
  permissions: mask, channels: z.array(z.object({ id: z.uuid(), name: z.string(), kind: channelKindSchema })),
});
export const workspaceRoleSchema = z.object({ id: z.uuid(), name: z.string(), permissions: mask });
export const workspaceMemberSchema = z.object({ id: z.uuid(), handle: z.string(), roleIds: z.array(z.uuid()) });
export const membershipResultSchema = z.object({ userId: z.uuid(), roleId: z.uuid() }).strict();
export type WorkspaceAccess = z.infer<typeof workspaceAccessSchema>;
export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;
export type WorkspaceMember = z.infer<typeof workspaceMemberSchema>;
export type ChannelRestriction = z.infer<typeof channelRestrictionSchema>;
