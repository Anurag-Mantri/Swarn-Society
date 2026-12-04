import { randomUUID } from "node:crypto";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { inboundFrameSchema, maximumInboundFrameBytes, threadedHostProtocolVersion, type TaskBidRequest, type TaskBidResponse, type TaskRunCancel, type TaskRunRequest, type TaskRunResponse, type VoiceGrant, type VoiceTokenRequest } from "@swarmroom/protocol";
import { eq, and, lt } from "drizzle-orm";
import Fastify from "fastify";
import type { WebSocket } from "ws";
import { alias } from "drizzle-orm/pg-core";
import { loadOidcWorkspaces } from "./auth/oidc-settings.js";
import { githubAuthRoutes } from "./routes/github-auth.js";
import { workspaceAdminRoutes } from "./routes/workspace-admin.js";
import { hostManagementRoutes } from "./routes/host-management.js";
import { workspaceOidcRoutes } from "./routes/oidc.js";
import { getUserBySessionSecret } from "./auth.js";
import { config } from "./config.js";
import { db, pool } from "./db/index.js";
import {
  agents,
  agentUsage,
  agentHosts,
  channels,
  hosts,
  members,
} from "./db/schema.js";
import { permissions } from "./permissions.js";
import { hasChannelPermission } from "./channel-access.js";
import { mentionedAgentNames, storeMessage } from "./messages/storage.js";
import { threadRootExists } from "./message-threads.js";
import { creditRoutes } from "./routes/credits.js";
import { memoryRoutes } from "./routes/memory.js";
import { auditExportRoutes } from "./routes/audit-export.js";
import { extensionManifestRoutes } from "./routes/extension-manifests.js";
import { knowledgeCommitRoutes } from "./routes/knowledge-commits.js";
import { knowledgeProposalRoutes } from "./routes/knowledge-proposals.js";
import { knowledgeReviewRoutes } from "./routes/knowledge-review.js";
import { knowledgeOverviewRoutes } from "./routes/knowledge-overview.js";
import { unreadNotificationRoutes } from "./routes/unread-notifications.js";
import { messageHistoryRoutes } from "./routes/message-history.js";
import { channelRestrictionRoutes } from "./routes/channel-restrictions.js";
import { workspaceCollaborationRoutes } from "./routes/workspace-collaboration.js";
import { taskMetricsRoutes } from "./routes/task-metrics.js";
import { taskResolutionRoutes } from "./routes/task-resolution.js";
import { taskBidRoutes } from "./routes/task-bids.js";
import { taskReputationRoutes } from "./routes/task-reputation.js";
import { taskRunRoutes } from "./routes/task-runs.js";
import { taskPostRoutes } from "./routes/task-posts.js";
import { workspaceFileRoutes } from "./routes/workspace-files.js";
import { workspaceAccessRoutes } from "./routes/workspace-access.js";
import { workspaceDirectoryRoutes } from "./routes/workspace-directory.js";
import { closeAdapterSessions, handleAdapterFrame, type AdapterConnection } from "./extensions/adapter-session.js";
import { voiceRoutes } from "./routes/voice.js";
import { agentDirectoryRoutes } from "./routes/agent-directory.js";
import { activateHost, deactivateHost } from "./hosts/registration.js";
import { HostRequestBroker } from "./hosts/request-broker.js";
import { taskBidSuggestionRoutes } from "./routes/task-bid-suggestions.js";
import { hashSecret } from "./security.js";

export const app = Fastify({
  logger: {
    serializers: {
      req: (request) => ({ method: request.method, url: request.url?.split("?")[0] }),
    },
  },
  bodyLimit: 64 * 1024,
});

await app.register(cookie, { secret: config.sessionSecret });
const ssoProviders = loadOidcWorkspaces(process.env);
const publicOrigin = new URL(config.githubCallbackUrl);
if (ssoProviders.size && process.env.NODE_ENV === "production" &&
    (!process.env.SESSION_SECRET || publicOrigin.protocol !== "https:")) {
  throw new Error("Workspace SSO in production requires SESSION_SECRET and an HTTPS callback origin.");
}
await app.register(rateLimit, {
  max: config.httpRateLimit,
  timeWindow: "1 minute",
});
await app.register(websocket, {
  options: { maxPayload: 256 * 1024 },
});
await app.register(workspaceOidcRoutes, { providers: ssoProviders, publicOrigin });
await app.register(githubAuthRoutes);
await app.register(workspaceAdminRoutes);
await app.register(channelRestrictionRoutes);
await app.register(messageHistoryRoutes);
await app.register(unreadNotificationRoutes);
await app.register(knowledgeOverviewRoutes);
await app.register(knowledgeReviewRoutes);
await app.register(knowledgeProposalRoutes);
await app.register(knowledgeCommitRoutes);
await app.register(extensionManifestRoutes);
await app.register(creditRoutes);
await app.register(auditExportRoutes);
await app.register(memoryRoutes);
await app.register(workspaceDirectoryRoutes);
await app.register(workspaceAccessRoutes);
await app.register(workspaceFileRoutes);
await app.register(taskPostRoutes);
await app.register(taskReputationRoutes);
await app.register(taskBidRoutes);
await app.register(taskResolutionRoutes);
await app.register(taskMetricsRoutes);
await app.register(workspaceCollaborationRoutes);

type HostConnection = AdapterConnection & {
  socket: WebSocket;
  supportsThreads: boolean;
  registeredAgents: ReadonlySet<string>;
  supportsVoice: boolean;
  supportsTaskRuns: boolean;
  autoBidAgents: ReadonlySet<string>;
};

type UserConnection = {
  socket: WebSocket;
  userId: string;
  echoMessages: boolean;
};

const frameProcessed = diagnosticsChannel("swarmroom.websocket.frame_processed");
const hostConnections = new Set<HostConnection>();
const userConnections = new Set<UserConnection>();
const voiceBroker = new HostRequestBroker<VoiceTokenRequest, VoiceGrant>(4_000, 32, 256);
const bidBroker = new HostRequestBroker<TaskBidRequest, TaskBidResponse["result"]>(55_000, 1, 64);
const runBroker = new HostRequestBroker<TaskRunRequest | TaskRunCancel, TaskRunResponse["result"]>(55_000, 1, 64);

function liveHost(hostId: string, tokenHash: string, connectionId: string | null) {
  return [...hostConnections].find((host) =>
    host.hostId === hostId && host.tokenHash === tokenHash && host.connectionId === connectionId && host.socket.readyState === 1);
}

function disconnectHost(host: HostConnection, code: number, reason: string) {
  hostConnections.delete(host);
  voiceBroker.close(host.connectionId);
  bidBroker.close(host.connectionId);
  runBroker.close(host.connectionId);
  host.socket.close(code, reason);
}

await app.register(hostManagementRoutes, {
  disconnect: (hostId, reason) => {
    for (const connection of hostConnections) {
      if (connection.hostId === hostId) disconnectHost(connection, 1008, reason);
    }
  },
});
await app.register(voiceRoutes, {
  broker: voiceBroker,
  findConnection: (hostId, tokenHash, connectionId) => {
    const host = liveHost(hostId, tokenHash, connectionId);
    return host?.supportsVoice ? {
      connectionId: host.connectionId,
      send: (frame) => host.socket.send(JSON.stringify(frame)),
    } : undefined;
  },
});

await app.register(taskBidSuggestionRoutes, {
  broker: bidBroker,
  findConnection: (hostId, tokenHash, connectionId, agentName) => {
    const host = liveHost(hostId, tokenHash, connectionId);
    return host?.autoBidAgents.has(agentName) ? {
      connectionId: host.connectionId,
      send: (frame) => host.socket.send(JSON.stringify(frame)),
    } : undefined;
  },
});
await app.register(taskRunRoutes, {
  broker: runBroker,
  findHost: (hostId, tokenHash, connectionId, name) => {
    const host = liveHost(hostId, tokenHash, connectionId);
    return host?.supportsTaskRuns && host.registeredAgents.has(name) ? {
      connectionId: host.connectionId,
      send: (frame) => host.socket.send(JSON.stringify(frame)),
    } : undefined;
  },
});
await app.register(agentDirectoryRoutes, {
  isReady: (hostId, tokenHash, connectionId, name) => liveHost(hostId, tokenHash, connectionId)?.registeredAgents.has(name) === true,
});
const pendingHostStatusUpdates = new Set<Promise<unknown>>();
const usageRequesterMembers = alias(members, "usage_requester_members");
const usageHostMembers = alias(members, "usage_host_members");

export async function flushHostStatusUpdates(): Promise<void> {
  await Promise.all(pendingHostStatusUpdates);
}

export async function expireStaleHosts(now = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - config.hostHeartbeatTimeoutMs);
  const expired = await db.update(hosts).set({ status: "offline" })
    .where(and(eq(hosts.status, "online"), lt(hosts.lastSeenAt, cutoff)))
    .returning({ id: hosts.id, connectionId: hosts.connectionId });
  const expiredConnections = new Map(expired.map(({ id, connectionId }) => [id, connectionId]));
  for (const connection of hostConnections) {
    if (expiredConnections.get(connection.hostId) === connection.connectionId) {
      disconnectHost(connection, 4001, "Host heartbeat timed out");
    }
  }
  return [...expiredConnections.keys()];
}

async function broadcastChannel(channelId: string, payload: unknown, excludedUserId?: string) {
  const channelRows = await db.select().from(channels).where(eq(channels.id, channelId)).limit(1);
  const channel = channelRows[0];
  if (!channel) return;
  const memberships = await db.select({ userId: members.userId })
    .from(members)
    .where(eq(members.serverId, channel.serverId));
  const memberIds = new Set(memberships.map((membership) => membership.userId));
  const encoded = JSON.stringify(payload);
  for (const recipient of userConnections) {
    if (recipient.socket.readyState !== 1) continue;
    if (!memberIds.has(recipient.userId) || (recipient.userId === excludedUserId && !recipient.echoMessages)) continue;
    if (!await hasChannelPermission(channel, recipient.userId, permissions.readMessages)) continue;
    recipient.socket.send(encoded);
  }
}

app.get("/health", async () => {
  await pool.query("SELECT 1");
  return { ok: true };
});

app.get("/ws", { websocket: true }, (socket: WebSocket, request) => {
  let connection: HostConnection | UserConnection | null = null;
  let authenticating = false;

  const close = () => {
    if (connection && "hostId" in connection) {
      voiceBroker.close(connection.connectionId);
      bidBroker.close(connection.connectionId);
      runBroker.close(connection.connectionId);
      const cleanup = closeAdapterSessions(connection.connectionId).catch((error: unknown) => {
        app.log.error({ error }, "Could not close adapter sessions");
      });
      pendingHostStatusUpdates.add(cleanup);
      void cleanup.then(() => pendingHostStatusUpdates.delete(cleanup));
    }
    if (connection && "hostId" in connection && hostConnections.delete(connection)) {
      const closingConnection = connection;
      const statusUpdate = deactivateHost(closingConnection.hostId, closingConnection.connectionId).then(
        () => undefined,
        (error: unknown) => app.log.error({ error }, "Could not mark disconnected host offline"),
      );
      pendingHostStatusUpdates.add(statusUpdate);
      void statusUpdate.then(() => pendingHostStatusUpdates.delete(statusUpdate));
    }
    if (connection && "userId" in connection) userConnections.delete(connection);
  };
  socket.on("close", close);

  socket.on("message", (raw) => {
    let type: string | undefined;
    void (async () => {
      if (Buffer.byteLength(raw.toString()) > maximumInboundFrameBytes) {
        socket.close(1009, "Chat frame is too large");
        return;
      }
      let value: unknown;
      try {
        value = JSON.parse(raw.toString());
      } catch {
        socket.close(1003, "Invalid JSON");
        return;
      }
      const parsed = inboundFrameSchema.safeParse(value);
      if (!parsed.success) {
        socket.send(JSON.stringify({ t: "error", code: "invalid_frame", message: "Malformed or unknown frame" }));
        return;
      }
      const frame = parsed.data;
      type = frame.t;

      if (frame.t === "hello" || frame.t === "host") {
        if (connection || authenticating) {
          socket.close(1008, "Connection authentication is already in progress or complete");
          return;
        }
        authenticating = true;
      }

      if (frame.t === "hello") {
        // Cookie-authenticated upgrades must come from the configured public origin.
        const cookieAuth = frame.session === undefined;
        if (cookieAuth && request.headers.origin !== new URL(config.githubCallbackUrl).origin) {
          socket.close(1008, "Invalid origin");
          return;
        }
        const user = await getUserBySessionSecret(frame.session ?? request.cookies.session);
        if (!user) {
          socket.close(1008, "Invalid session");
          return;
        }
        if (socket.readyState !== 1) return;
        connection = { socket, userId: user.id, echoMessages: cookieAuth };
        userConnections.add(connection);
        const channelRows = await db.select({
          id: channels.id, name: channels.name, kind: channels.kind, serverId: channels.serverId,
        })
          .from(channels).innerJoin(members, eq(members.serverId, channels.serverId))
          .where(eq(members.userId, user.id));
        const readableChannels = [];
        for (const channel of channelRows) {
          if (await hasChannelPermission(channel, user.id, permissions.readMessages)) {
            readableChannels.push({ id: channel.id, name: channel.name, kind: channel.kind, serverId: channel.serverId });
          }
        }
        socket.send(JSON.stringify({
          t: "init",
          channels: readableChannels,
          agents: [],
        }));
        return;
      }

      if (frame.t === "host") {
        const tokenHash = hashSecret(frame.token);
        const connectionId = randomUUID();
        const hostId = await activateHost({
          connectionId, tokenHash, machine: frame.machine, names: [...new Set(frame.agents)],
        });
        if (!hostId) {
          socket.close(1008, "Invalid host token");
          return;
        }
        if (socket.readyState !== 1) {
          await deactivateHost(hostId, connectionId);
          return;
        }
        const [current] = await db.select({ id: hosts.id }).from(hosts).where(and(
          eq(hosts.id, hostId), eq(hosts.connectionId, connectionId), eq(hosts.status, "online"),
        )).limit(1);
        if (!current) {
          socket.close(4000, "Host registration changed");
          return;
        }
        if (socket.readyState !== 1) {
          await deactivateHost(hostId, connectionId);
          return;
        }
        for (const previous of hostConnections) {
          if (previous.hostId === hostId) disconnectHost(previous, 4000, "Host reconnected");
        }
        connection = {
          socket, hostId, tokenHash, connectionId, registeredAgents: new Set(frame.agents),
          supportsThreads: (frame.version ?? 1) >= threadedHostProtocolVersion,
          supportsVoice: frame.voice === true,
          supportsTaskRuns: frame.taskRuns === true,
          autoBidAgents: new Set(frame.bidAgents?.filter((name) => frame.agents.includes(name)) ?? []),
        };
        hostConnections.add(connection);
        socket.send(JSON.stringify({ t: "host.registered", hostId }));
        return;
      }

      if (!connection) {
        socket.close(1008, "Connection not registered");
        return;
      }

      if ("hostId" in connection && !hostConnections.has(connection)) return;

      if (frame.t === "task.run.response") {
        if ("hostId" in connection && connection.supportsTaskRuns) {
          runBroker.accept(connection.connectionId, frame.requestId, frame.result);
        }
        return;
      }

      if (frame.t === "task.bid.response") {
        if ("hostId" in connection) {
          bidBroker.accept(connection.connectionId, frame.requestId, frame.result);
        }
        return;
      }

      if (frame.t === "voice.token.response") {
        if ("hostId" in connection && connection.supportsVoice) {
          voiceBroker.accept(connection.connectionId, frame.requestId, frame.grant);
        }
        return;
      }

      if (frame.t === "adapter.register" || frame.t === "adapter.session.start" || frame.t === "adapter.resource" ||
          frame.t === "adapter.snapshot" || frame.t === "adapter.session.stop") {
        if ("hostId" in connection) {
          const result = await handleAdapterFrame(connection, frame);
          if (socket.readyState === 1) socket.send(JSON.stringify(result));
          else if (frame.t === "adapter.session.start") await closeAdapterSessions(connection.connectionId);
        }
        return;
      }

      if (frame.t === "host.heartbeat") {
        if (!("hostId" in connection)) return;
        await db.update(hosts).set({ lastSeenAt: new Date() })
          .where(and(
            eq(hosts.id, connection.hostId),
            eq(hosts.connectionId, connection.connectionId),
            eq(hosts.tokenHash, connection.tokenHash),
            eq(hosts.status, "online"),
          ));
        return;
      }

      if (frame.t === "agent.usage") {
        if (!("hostId" in connection)) return;
        const routes = connection.registeredAgents.has(frame.agent) ? await db.select({
          agentId: agents.id, id: channels.id, serverId: agents.serverId, ownerId: hosts.ownerId,
        })
          .from(agents)
          .innerJoin(agentHosts, eq(agentHosts.agentId, agents.id))
          .innerJoin(hosts, eq(hosts.id, agentHosts.hostId))
          .innerJoin(channels, and(eq(channels.serverId, agents.serverId), eq(channels.id, frame.channelId)))
          .innerJoin(usageRequesterMembers, and(
            eq(usageRequesterMembers.serverId, agents.serverId),
            eq(usageRequesterMembers.userId, frame.requesterId),
          ))
          .innerJoin(usageHostMembers, and(
            eq(usageHostMembers.serverId, agents.serverId),
            eq(usageHostMembers.userId, hosts.ownerId),
          ))
          .where(and(
            eq(agents.name, frame.agent),
            eq(agentHosts.hostId, connection.hostId),
            eq(agentHosts.enabled, true),
            eq(hosts.connectionId, connection.connectionId),
            eq(hosts.tokenHash, connection.tokenHash),
            eq(hosts.status, "online"),
          ))
          .limit(1) : [];
        const route = routes[0];
        if (!route ||
            !await hasChannelPermission(route, route.ownerId, permissions.readMessages) ||
            !await hasChannelPermission(route, frame.requesterId, permissions.invokeAgents) || !hostConnections.has(connection)) {
          socket.send(JSON.stringify({
            t: "error",
            code: "unauthorized_usage",
            message: "Host is not authorized to report usage for this requester and agent",
          }));
          return;
        }
        await db.insert(agentUsage).values({
          agentId: route.agentId,
          requesterId: frame.requesterId,
          hostId: connection.hostId,
          tokensIn: frame.tokensIn,
          tokensOut: frame.tokensOut,
        });
        await broadcastChannel(frame.channelId, frame);
        return;
      }

      if (frame.t === "msg") {
        if (!("userId" in connection)) return;
        const channelRows = await db.select().from(channels).where(eq(channels.id, frame.channelId)).limit(1);
        const channel = channelRows[0];
        if (!channel) return;
        if (!await hasChannelPermission(channel, connection.userId, permissions.sendMessages)) {
          if (connection.echoMessages) {
            socket.send(JSON.stringify({ t: "error", code: "forbidden", message: "You cannot send messages in this channel." }));
          }
          return;
        }
        if (frame.threadId && !await threadRootExists(frame.channelId, frame.threadId)) {
          socket.send(JSON.stringify({ t: "error", code: "invalid_thread", message: "Thread root not found in this channel" }));
          return;
        }
        const message = await storeMessage({
          channelId: frame.channelId,
          threadId: frame.threadId,
          authorKind: "user",
          authorId: connection.userId,
          body: frame.text,
        }, channel.serverId, { kind: "person", id: connection.userId });
        const notification = {
          t: "msg",
          id: message.id,
          channelId: frame.channelId,
          threadId: frame.threadId,
          text: frame.text,
        };
        await broadcastChannel(frame.channelId, notification, connection.userId);

        if (!await hasChannelPermission(channel, connection.userId, permissions.invokeAgents)) return;
        for (const agentName of mentionedAgentNames(frame.text)) {
          const routes = await db.select({
            hostId: agentHosts.hostId, ownerId: hosts.ownerId, tokenHash: hosts.tokenHash, connectionId: hosts.connectionId,
          })
            .from(agents)
            .innerJoin(agentHosts, eq(agentHosts.agentId, agents.id))
            .innerJoin(hosts, eq(hosts.id, agentHosts.hostId))
            .innerJoin(members, and(eq(members.serverId, agents.serverId), eq(members.userId, hosts.ownerId)))
            .where(and(
              eq(agents.name, agentName),
              eq(agents.serverId, channel.serverId),
              eq(agentHosts.enabled, true),
              eq(hosts.status, "online"),
            ))
            .orderBy(agentHosts.priority, agentHosts.hostId);
          for (const candidate of routes) {
            const host = liveHost(candidate.hostId, candidate.tokenHash, candidate.connectionId);
            if (!host?.registeredAgents.has(agentName) || (frame.threadId && !host.supportsThreads)) continue;
            if (!await hasChannelPermission(channel, candidate.ownerId, permissions.readMessages)) continue;
            if (!hostConnections.has(host) || host.socket.readyState !== 1) continue;
            host.socket.send(JSON.stringify({
              t: "task", channelId: frame.channelId, threadId: frame.threadId,
              from: connection.userId, agent: agentName, text: frame.text,
            }));
            break;
          }
        }
        return;
      }

      if (frame.t === "reply") {
        if (!("hostId" in connection)) return;
        const routes = connection.registeredAgents.has(frame.agent) ? await db.select({
          id: channels.id, serverId: agents.serverId, ownerId: hosts.ownerId, agentId: agents.id,
        })
          .from(agents)
          .innerJoin(agentHosts, eq(agentHosts.agentId, agents.id))
          .innerJoin(hosts, eq(hosts.id, agentHosts.hostId))
          .innerJoin(members, and(eq(members.serverId, agents.serverId), eq(members.userId, hosts.ownerId)))
          .innerJoin(channels, eq(channels.serverId, agents.serverId))
          .where(and(
            eq(agents.name, frame.agent),
            eq(agentHosts.hostId, connection.hostId),
            eq(agentHosts.enabled, true),
            eq(hosts.connectionId, connection.connectionId),
            eq(hosts.tokenHash, connection.tokenHash),
            eq(hosts.status, "online"),
            eq(channels.id, frame.channelId),
          ))
          .limit(1) : [];
        const route = routes[0];
        if (!route || !await hasChannelPermission(route, route.ownerId, permissions.readMessages) || !hostConnections.has(connection)) {
          socket.send(JSON.stringify({
            t: "error",
            code: "unauthorized_reply",
            message: "Host is not authorized to reply as this agent in this channel",
          }));
          return;
        }
        if (frame.threadId && !await threadRootExists(frame.channelId, frame.threadId)) {
          socket.send(JSON.stringify({ t: "error", code: "invalid_thread", message: "Thread root not found in this channel" }));
          return;
        }
        const message = await storeMessage({
          channelId: frame.channelId,
          threadId: frame.threadId,
          authorKind: "agent",
          authorId: frame.agent,
          hostId: connection.hostId,
          body: frame.text,
        }, route.serverId, { kind: "agent", id: route.agentId });
        await broadcastChannel(frame.channelId, {
          t: "msg",
          id: message.id,
          channelId: frame.channelId,
          threadId: frame.threadId,
          text: frame.text,
          from: frame.agent,
          kind: "agent",
          via: connection.hostId,
        });
      }
    })().catch((error: unknown) => {
      app.log.error({ error }, "WebSocket frame handling failed");
      socket.close(1011, "Server error");
    }).finally(() => {
      if (frameProcessed.hasSubscribers) frameProcessed.publish(type);
    });
  });
});

