import { z } from "zod";

export const channelRestrictionParamsSchema = z.object({
  channelId: z.string().uuid(),
  roleId: z.string().uuid(),
}).strict();

export const channelRestrictionInputSchema = z.object({
  denied: z.number().int().min(0).max(7),
}).strict();

export const channelRestrictionSchema = channelRestrictionInputSchema.extend({
  roleId: channelRestrictionParamsSchema.shape.roleId,
});
export const channelRestrictionListSchema = z.array(channelRestrictionSchema);
