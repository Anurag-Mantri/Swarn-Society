import { db } from "../db/index.js";
import { and, eq, inArray } from "drizzle-orm";
import { agents, messages } from "../db/schema.js";
import { recordKnowledgeEvent } from "../knowledge/storage.js";

export function mentionedAgentNames(body: string): string[] {
  return [...new Set(Array.from(body.matchAll(/(?:^|\s)@([a-zA-Z0-9_-]+)/g), match => match[1]!))];
}

export function storeMessage(
  input: typeof messages.$inferInsert,
  serverId: string,
  author: { kind: "person" | "agent"; id: string },
) {
  return db.transaction(async (transaction) => {
    const [message] = await transaction.insert(messages).values(input).returning({
      id: messages.id, createdAt: messages.createdAt,
    });
    if (!message) throw new Error("Message insert did not return an ID");
    const names = mentionedAgentNames(input.body);
    const mentioned = names.length ? await transaction.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.serverId, serverId), inArray(agents.name, names)))
      .orderBy(agents.id).limit(100) : [];
    await recordKnowledgeEvent(transaction, {
      type: "message.posted", sourceId: message.id, occurredAt: message.createdAt.toISOString(),
      serverId, channelId: input.channelId, messageId: message.id, author, mentionedAgentIds: mentioned.map(agent => agent.id),
    });
    return message;
  });
}
