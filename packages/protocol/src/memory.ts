import { z } from "zod";

const targetId = z.string().uuid();
const scope = {
  scope: z.enum(["workspace", "channel", "agent"]),
  targetId: targetId.optional(),
};
const scopeMatchesTarget = (value: { scope: string; targetId?: string }) =>
  (value.scope === "workspace") === (value.targetId === undefined);
const scopeError = { path: ["targetId"], message: "Channel and agent memory require a target ID." };

export const memorySearchSchema = z.object({
  ...scope, q: z.string().trim().max(200).default(""),
}).strict().refine(scopeMatchesTarget, scopeError);

export const memoryWriteSchema = z.object({
  ...scope, body: z.string().trim().min(1).max(4000),
}).strict().refine(scopeMatchesTarget, scopeError);

export type MemoryScope = "workspace" | "channel" | "agent";
export const memoryAgentSchema = z.object({ id: targetId, name: z.string().min(1) });
const note = z.object({ id: targetId, authorId: targetId, body: z.string().min(1).max(4000), createdAt: z.iso.datetime() });
export const memoryNoteSchema = z.discriminatedUnion("scope", [
  note.extend({ scope: z.literal("workspace"), channelId: z.null(), agentId: z.null() }),
  note.extend({ scope: z.literal("channel"), channelId: targetId, agentId: z.null() }),
  note.extend({ scope: z.literal("agent"), channelId: z.null(), agentId: targetId }),
]);
export type MemoryNote = z.infer<typeof memoryNoteSchema>;
