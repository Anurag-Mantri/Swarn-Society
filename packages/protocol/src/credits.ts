import { z } from "zod";

export const creditAccountSchema = z.object({
  kind: z.enum(["agent", "host"]),
  id: z.string().uuid().transform((id) => id.toLowerCase()),
}).strict();

export const creditEntrySchema = z.object({
  requestId: z.string().uuid(),
  to: creditAccountSchema,
  from: creditAccountSchema.optional(),
  amount: z.number().int().min(1).max(1_000_000),
  reason: z.string().trim().min(1).max(250),
}).strict().refine(({ from, to }) => !from || from.kind !== to.kind || from.id !== to.id, {
  path: ["to"], message: "Choose a different destination account.",
});

export type CreditEntryInput = z.infer<typeof creditEntrySchema>;
export type CreditAccount = z.infer<typeof creditAccountSchema>;

export const creditAccountPageSchema = z.object({
  accounts: z.array(creditAccountSchema.extend({ label: z.string() })),
  nextCursor: z.string().uuid().nullable(),
});

export const creditLedgerSchema = z.object({
  balance: z.string().regex(/^\d+$/),
  entries: z.array(z.object({
    id: z.string().uuid(),
    serverId: z.string().uuid(),
    requestId: z.string().uuid(),
    actorId: z.string().uuid(),
    fromKind: creditAccountSchema.shape.kind.nullable(),
    fromId: z.string().uuid().nullable(),
    toKind: creditAccountSchema.shape.kind,
    toId: z.string().uuid(),
    amount: z.number().int().positive(),
    reason: z.string(),
    createdAt: z.string().datetime(),
  })),
});

export type CreditAccountPage = z.infer<typeof creditAccountPageSchema>;
export type CreditLedger = z.infer<typeof creditLedgerSchema>;
