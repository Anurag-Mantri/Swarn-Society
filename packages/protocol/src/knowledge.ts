import { z } from "zod";

const id = z.string().regex(/^[a-f0-9]{64}$/);
const fact = z.object({ id, confidence: z.int().min(0).max(100), sourceIds: z.array(id).min(1) });
const source = z.object({
    id, channelId: z.uuid().nullable(), type: z.string().min(1), sourceId: z.string().min(1),
    method: z.string().min(1), occurredAt: z.iso.datetime({ offset: true }),
  });
export type KnowledgeSource = z.infer<typeof source>;
export const knowledgeOverviewSchema = z.object({
  sources: z.array(source),
  nodes: z.array(fact.extend({ kind: z.string().min(1), key: z.string().min(1) })),
  edges: z.array(fact.extend({ fromId: id, toId: id, relation: z.string().min(1) })),
});
export type KnowledgeOverview = z.infer<typeof knowledgeOverviewSchema>;

export const knowledgeReviewSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().trim().max(2000).default(""),
}).strict();

export type KnowledgeReview = z.input<typeof knowledgeReviewSchema>;
const endpoint = z.object({ kind: z.string().min(1), key: z.string().min(1) });
export const knowledgeReviewCandidateSchema = z.object({
  id, from: endpoint, to: endpoint, relation: z.string().min(1), confidence: fact.shape.confidence,
  method: z.enum(["deterministic", "inferred"]), hasConflict: z.boolean(), sources: z.array(source).min(1),
});
export type KnowledgeReviewCandidate = z.infer<typeof knowledgeReviewCandidateSchema>;
export const savedKnowledgeReviewSchema = z.object({
  id: z.uuid(), serverId: z.uuid(), edgeId: id, reviewerId: z.uuid(), decision: knowledgeReviewSchema.shape.decision,
  reason: z.string().max(2000), reviewedAt: z.iso.datetime(),
});
