import { z } from "zod";

export const createAgentSchema = z.object({
  name: z.string().trim().min(1).max(100),
  role: z.string().trim().max(100).optional(),
}).strict();

export const createHostSchema = z.object({ machine: z.string().trim().min(1).max(100) }).strict();

export type WorkspaceAgent = {
  id: string;
  name: string;
  role: string;
  ownerId: string;
  connectedHosts: number;
};
export type AgentHost = {
  id: string;
  machine: string;
  priority: number | null;
  ready: boolean;
};
export type PersonalHost = { id: string; machine: string; status: string; lastSeenAt: string | null };
