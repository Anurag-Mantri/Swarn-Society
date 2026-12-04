import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "../db/index.js";
import { agentHosts, agents, hosts, members } from "../db/schema.js";

type Registration = { connectionId: string; tokenHash: string; machine: string; names: string[] };

export function activateHost({ connectionId, tokenHash, machine, names }: Registration) {
  return db.transaction(async (transaction) => {
    const [host] = await transaction.update(hosts).set({
      connectionId, machineLabel: machine, status: "online", lastSeenAt: new Date(),
    }).where(and(eq(hosts.tokenHash, tokenHash), ne(hosts.status, "revoked")))
      .returning({ id: hosts.id, ownerId: hosts.ownerId });
    if (!host) return null;

    const owned = await transaction.select({ id: agents.id }).from(agents)
      .innerJoin(members, and(eq(members.serverId, agents.serverId), eq(members.userId, host.ownerId)))
      .where(and(eq(agents.ownerId, host.ownerId), inArray(agents.name, names)));
    if (owned.length) {
      await transaction.insert(agentHosts).values(owned.map(({ id: agentId }) => ({ agentId, hostId: host.id })))
        .onConflictDoNothing({ target: [agentHosts.agentId, agentHosts.hostId] });
    }

    await transaction.update(agentHosts).set({ enabled: false }).where(eq(agentHosts.hostId, host.id));
    const declared = transaction.select({ id: agents.id }).from(agents)
      .innerJoin(members, and(eq(members.serverId, agents.serverId), eq(members.userId, host.ownerId)))
      .where(inArray(agents.name, names));
    await transaction.update(agentHosts).set({ enabled: true }).where(and(
      eq(agentHosts.hostId, host.id), inArray(agentHosts.agentId, declared),
    ));
    return host.id;
  });
}

export function deactivateHost(hostId: string, connectionId: string) {
  return db.update(hosts).set({ status: "offline", connectionId: null }).where(and(
    eq(hosts.id, hostId), eq(hosts.connectionId, connectionId), eq(hosts.status, "online"),
  ));
}
