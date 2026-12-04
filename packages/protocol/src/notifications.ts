import { z } from "zod";

export const markChannelReadSchema = z.object({ messageId: z.string().uuid() }).strict();

export const channelUnreadSchema = z.object({ channelId: z.uuid(), count: z.int().min(1).max(100) }).strict();
export const channelReadAckSchema = z.object({ ok: z.literal(true) }).strict();

export type ChannelUnread = z.infer<typeof channelUnreadSchema>;
