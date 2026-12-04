import { z } from "zod";

export const createAgentSchema = z.object({
  name: z.string().trim().min(1).max(100),
  role: z.string().trim().max(100).optional(),
}).strict();

export const createHostSchema = z.object({ machine: z.string().trim().min(1).max(100) }).strict();

const id = z.uuid();
const machine = z.string().min(1);
const priority = z.int().min(0).max(10_000);
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const workspaceAgentSchema = z.object({
  id, name: z.string().min(1), role: z.string(), ownerId: id, connectedHosts: z.int().min(0).max(2_147_483_647),
}).strict();
export const createdAgentSchema = z.object({ id, serverId: id, ownerId: id, name: z.string().min(1), role: z.string() });
export const agentHostSchema = z.object({ id, machine, priority: priority.nullable(), ready: z.boolean() }).strict();
export const assignedHostSchema = z.object({ agentId: id, hostId: id, priority }).strict();
export const personalHostSchema = z.object({
  id, machine, status: z.enum(["online", "offline", "revoked"]), lastSeenAt: z.iso.datetime({ offset: true }).nullable(),
}).strict();
export const rotatedHostSchema = z.object({ id, token }).strict();
export const registeredHostSchema = rotatedHostSchema.extend({ machine });
export const revokedHostSchema = z.object({ ok: z.literal(true) }).strict();
export type WorkspaceAgent = z.infer<typeof workspaceAgentSchema>;
export type AgentHost = z.infer<typeof agentHostSchema>;
export type PersonalHost = z.infer<typeof personalHostSchema>;
