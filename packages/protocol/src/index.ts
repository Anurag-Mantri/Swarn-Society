import { z } from "zod";
import { adapterAckSchema, adapterFrames } from "./adapter-frames.js";
import { taskRunCancelSchema, taskRunRequestSchema, taskRunResponseSchema } from "./task-runs.js";
import { taskBidRequestSchema, taskBidResponseSchema } from "./agent-bids.js";
import { voiceTokenRequestSchema, voiceTokenResponseSchema } from "./voice.js";

const text = (max: number) => z.string().trim().min(1).max(max);
const threadId = z.string().uuid().optional();
export const threadedHostProtocolVersion = 2;

import { channelKindSchema } from "./channel-kind.js";
export { channelKindSchema };
export type { ChannelKind } from "./channel-kind.js";

export const healthResponseSchema = z.object({ ok: z.boolean() }).strict();
export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const createChannelSchema = z.object({
  name: z.string().trim().min(1),
  kind: channelKindSchema.default("text"),
}).strict();

export const helloSchema = z.object({
  t: z.literal("hello"),
  session: text(512).optional(),
  version: z.number().int().positive().optional(),
}).strict();

export const hostSchema = z.object({
  t: z.literal("host"),
  token: text(512),
  machine: text(100),
  agents: z.array(text(100)).min(1).max(100),
  version: z.number().int().positive().optional(),
  voice: z.literal(true).optional(),
  bidAgents: z.array(text(100)).min(1).max(100).optional(),
  taskRuns: z.literal(true).optional(),
}).strict();

export const hostHeartbeatSchema = z.object({
  t: z.literal("host.heartbeat"),
  at: z.string().datetime().optional(),
}).strict();

export const messageSchema = z.object({
  t: z.literal("msg"),
  channelId: text(100),
  text: text(4000),
  threadId,
}).strict();

const persistedMessageSchema = messageSchema.extend({
  id: z.string().uuid(),
  channelId: z.string().uuid(),
});

export const messageBroadcastSchema = z.union([
  persistedMessageSchema,
  persistedMessageSchema.extend({
    kind: z.literal("agent"),
    from: text(100),
    via: z.string().uuid(),
    text: text(8000),
  }),
]);

export const replySchema = z.object({
  t: z.literal("reply"),
  channelId: text(100),
  agent: text(100),
  text: text(8000),
  threadId,
}).strict();

export const agentUsageSchema = z.object({
  t: z.literal("agent.usage"),
  channelId: text(100),
  agent: text(100),
  requesterId: z.string().uuid(),
  tokensIn: z.number().int().nonnegative().max(10_000_000),
  tokensOut: z.number().int().nonnegative().max(10_000_000),
}).strict();

export const taskSchema = z.object({
  t: z.literal("task"),
  channelId: text(100),
  from: text(100),
  agent: text(100),
  text: text(4000),
  threadId,
}).strict();

export const initSchema = z.object({
  t: z.literal("init"),
  channels: z.array(z.object({
    id: z.string(),
    name: z.string(),
    kind: channelKindSchema.default("text"),
    serverId: z.string().uuid().optional(),
  })),
  agents: z.array(z.object({
    name: z.string(),
    hostId: z.string(),
    online: z.boolean(),
  })),
}).strict();

export const hostRegisteredSchema = z.object({
  t: z.literal("host.registered"),
  hostId: text(100),
}).strict();

export const errorSchema = z.object({
  t: z.literal("error"),
  code: text(100),
  message: text(1000),
}).strict();

export const hostClientFrameSchema = z.discriminatedUnion("t", [
  hostSchema,
  hostHeartbeatSchema,
  agentUsageSchema,
  replySchema,
  voiceTokenResponseSchema,
  taskBidResponseSchema,
  taskRunResponseSchema,
  ...adapterFrames,
]);

export const hostServerFrameSchema = z.discriminatedUnion("t", [
  taskSchema,
  hostRegisteredSchema,
  adapterAckSchema,
  voiceTokenRequestSchema,
  taskBidRequestSchema,
  taskRunRequestSchema,
  taskRunCancelSchema,
  errorSchema,
]);

export const inboundFrameSchema = z.discriminatedUnion("t", [
  helloSchema,
  hostSchema,
  hostHeartbeatSchema,
  agentUsageSchema,
  messageSchema,
  replySchema,
  voiceTokenResponseSchema,
  taskBidResponseSchema,
  taskRunResponseSchema,
  ...adapterFrames,
]);

export type Hello = z.infer<typeof helloSchema>;
export type Host = z.infer<typeof hostSchema>;
export type HostHeartbeat = z.infer<typeof hostHeartbeatSchema>;
export type Message = z.infer<typeof messageSchema>;
export type Reply = z.infer<typeof replySchema>;
export type AgentUsage = z.infer<typeof agentUsageSchema>;
export type Task = z.infer<typeof taskSchema>;
export type Init = z.infer<typeof initSchema>;
export type HostRegistered = z.infer<typeof hostRegisteredSchema>;
export type ErrorFrame = z.infer<typeof errorSchema>;
export type HostClientFrame = z.infer<typeof hostClientFrameSchema>;
export type HostServerFrame = z.infer<typeof hostServerFrameSchema>;

export { createWorkspaceFileSchema, workspacePathSchema } from "./workspace-path.js";
export { maximumSnapshotBytes, maximumSnapshotFiles, workspaceSnapshotBranch, workspaceSnapshotSchema } from "./workspace-snapshot.js";
export type { WorkspaceSnapshot } from "./workspace-snapshot.js";
export * from "./channel-restrictions.js";
export * from "./task-posts.js";
export * from "./knowledge.js";
export { extensionApprovalSchema, extensionCapability, extensionManifestRecordSchema, extensionManifestSchema, hostExtensionApprovalRecordSchema } from "./extensions.js";
export type { ExtensionCapability, ExtensionManifest, ExtensionManifestRecord, HostExtensionApprovalRecord } from "./extensions.js";
export { adapterAckSchema, adapterFrameSchema } from "./adapter-frames.js";
export type { AdapterFrame } from "./adapter-frames.js";
export * from "./credits.js";
export * from "./audit.js";
export * from "./memory.js";
export * from "./github-receipt.js";
export * from "./knowledge-proposals.js";
export * from "./task-reputation.js";
export * from "./voice.js";
export { workspaceSsoIdSchema } from "./workspace-sso.js";
export { markChannelReadSchema, channelUnreadSchema, channelReadAckSchema } from "./notifications.js";
export type { ChannelUnread } from "./notifications.js";
export { taskBidCandidatesSchema, agentBidResultSchema } from "./agent-bids.js";
export type { TaskBidCandidate, TaskBidRequest, TaskBidResponse } from "./agent-bids.js";
export { containsKnownSecret } from "./secret-patterns.js";
export { workspaceAccessChangedCode, workspaceAccountIdSchema, workspacePermissions, workspaceAccessSchema, workspaceRoleSchema, workspaceMemberSchema, membershipResultSchema } from "./workspace-access.js";
export type { WorkspaceAccess, WorkspaceMember, WorkspaceRole, ChannelRestriction } from "./workspace-access.js";
export * from "./agent-directory.js";
export * from "./task-runs.js";

export const maximumInboundFrameBytes = 16 * 1024;
