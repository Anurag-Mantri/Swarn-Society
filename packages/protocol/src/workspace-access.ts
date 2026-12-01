import { z } from "zod";
import type { ChannelKind } from "./index.js";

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

export type WorkspaceAccess = {
  permissions: number;
  channels: { id: string; name: string; kind: ChannelKind }[];
};
export type WorkspaceRole = { id: string; name: string; permissions: number };
export type WorkspaceMember = { id: string; handle: string; roleIds: string[] };
export type ChannelRestriction = { roleId: string; denied: number };
