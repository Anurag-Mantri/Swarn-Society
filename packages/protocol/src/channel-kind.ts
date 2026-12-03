import { z } from "zod";

export const channelKindSchema = z.enum(["text", "voice", "task"]);
export type ChannelKind = z.infer<typeof channelKindSchema>;
