import { z } from "zod";

const id = z.string().regex(/^[a-f0-9]{64}$/);
const fact = z.object({ id, confidence: z.int().min(0).max(100), sourceIds: z.array(id).min(1) });
export const knowledgeOverviewSchema = z.object({
  sources: z.array(z.object({
    id, channelId: z.uuid().nullable(), type: z.string().min(1), sourceId: z.string().min(1),
    method: z.string().min(1), occurredAt: z.iso.datetime({ offset: true }),
  })),
  nodes: z.array(fact.extend({ kind: z.string().min(1), key: z.string().min(1) })),
  edges: z.array(fact.extend({ fromId: id, toId: id, relation: z.string().min(1) })),
});
export type KnowledgeOverview = z.infer<typeof knowledgeOverviewSchema>;
