import { and, eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { knowledgeEdges, knowledgeEdgeSources, knowledgeSources } from "../db/knowledge-schema.js";
import { agentHosts, agentUsage, agents, channels, hosts, members, messages, users } from "../db/schema.js";
import { deactivateHost } from "../hosts/registration.js";
import { app, expireStaleHosts } from "../index.js";
import { hashSecret } from "../security.js";
import type { ScenarioFixture } from "./fixture.js";
import { connectWebSocket, nextWebSocketFrame } from "./websocket.js";

export function registerRealtimeScenarios(fixture: ScenarioFixture) {
  const { inject, sessionSecret } = fixture;

  it("routes WebSocket tasks only to the registered host and persists agent replies", async () => {
    const { userId } = fixture;
    const cookie = `session=${sessionSecret}`;
    const serverResponse = await inject({
      method: "POST",
      url: "/api/servers",
      headers: { cookie },
      payload: { name: "WebSocket integration workspace" },
    });
    const server = serverResponse.json<{ id: string }>();
    const channelResponse = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/channels`,
      headers: { cookie },
      payload: { name: "routing" },
    });
    expect(channelResponse.statusCode).toBe(201);
    const channel = channelResponse.json<{ id: string }>();
    expect(channel).toMatchObject({ kind: "text" });
    const typedChannels = [];
    for (const kind of ["voice", "task"]) {
      const response = await inject({
        method: "POST",
        url: `/api/servers/${server.id}/channels`,
        headers: { cookie },
        payload: { name: kind, kind },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ kind });
      typedChannels.push(response.json<{ id: string; name: string; kind: string }>());
    }
    const invalidChannel = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/channels`,
      headers: { cookie },
      payload: { name: "invalid", kind: "video" },
    });
    expect(invalidChannel.statusCode).toBe(400);
    const agentResponse = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/agents`,
      headers: { cookie },
      payload: { name: "routing-agent" },
    });
    expect(agentResponse.statusCode).toBe(201);

    const foreign = await inject({ method: "POST", url: "/api/servers", headers: { cookie }, payload: { name: "Foreign workspace" } });
    expect((await inject({ method: "POST", url: `/api/servers/${foreign.json().id}/agents`, headers: { cookie },
      payload: { name: "foreign-only" } })).statusCode).toBe(201);
    const hostResponse = await inject({
      method: "POST",
      url: "/api/hosts",
      headers: { cookie },
      payload: { machine: "routing test host" },
    });
    const host = hostResponse.json<{ id: string; token: string }>();
    const hostSockets: WebSocket[] = [];

    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Could not read test server address");
    const url = `ws://127.0.0.1:${address.port}/ws`;
    const hostSocket = await connectWebSocket(url);
    hostSockets.push(hostSocket);
    const userSocket = await connectWebSocket(url);
    try {
      const registered = nextWebSocketFrame(hostSocket, "host registration", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "host.registered");
      hostSocket.send(JSON.stringify({
        t: "host",
        token: host.token,
        machine: "routing test host",
        agents: ["routing-agent"],
        version: 2,
      }));
      expect(await registered).toMatchObject({ t: "host.registered", hostId: host.id });

      const initialized = nextWebSocketFrame(userSocket, "user initialization", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "init");
      userSocket.send(JSON.stringify({ t: "hello", session: sessionSecret }));
      expect(await initialized).toMatchObject({
        t: "init",
        channels: expect.arrayContaining([
          { id: channel.id, name: "routing", kind: "text", serverId: server.id },
          ...typedChannels.map(({ id, name, kind }) => ({ id, name, kind, serverId: server.id })),
        ]),
      });

      const task = nextWebSocketFrame(hostSocket, "agent task", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "task");
      userSocket.send(JSON.stringify({ t: "msg", channelId: channel.id, text: "@routing-agent @routing-agent @foreign-only @unknown inspect this" }));
      expect(await task).toMatchObject({
        t: "task",
        channelId: channel.id,
        agent: "routing-agent",
      });

      const registeredRoute = await db.select({
        agentId: agents.id,
        enabled: agentHosts.enabled,
        tokenHash: hosts.tokenHash,
        status: hosts.status,
        hostOwnerId: hosts.ownerId,
        channelServerId: channels.serverId,
      }).from(agents)
        .innerJoin(agentHosts, eq(agentHosts.agentId, agents.id))
        .innerJoin(hosts, eq(hosts.id, agentHosts.hostId))
        .innerJoin(members, and(eq(members.serverId, agents.serverId), eq(members.userId, hosts.ownerId)))
        .innerJoin(channels, eq(channels.serverId, agents.serverId))
        .where(and(
          eq(agents.name, "routing-agent"),
          eq(agentHosts.hostId, host.id),
          eq(agentHosts.enabled, true),
          eq(hosts.tokenHash, hashSecret(host.token)),
          eq(hosts.status, "online"),
          eq(channels.id, channel.id),
        ));
      expect(registeredRoute).toHaveLength(1);

      const reply = nextWebSocketFrame(hostSocket, "agent reply authorization", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "error");
      const userReply = nextWebSocketFrame(userSocket, "agent reply", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "msg" && "kind" in frame && frame.kind === "agent");
      hostSocket.send(JSON.stringify({ t: "reply", channelId: channel.id, agent: "routing-agent", text: "completed" }));
      const replyResult = await Promise.race([
        reply.then((frame) => ({ kind: "error" as const, frame })),
        userReply.then((frame) => ({ kind: "reply" as const, frame })),
      ]);
      expect(replyResult.kind).toBe("reply");
      if (replyResult.kind === "reply") {
        expect(replyResult.frame).toMatchObject({ t: "msg", text: "completed", from: "routing-agent", kind: "agent" });
      } else {
        expect(replyResult.frame).toMatchObject({ t: "error", code: "unauthorized_reply" });
      }

      const usageBroadcast = nextWebSocketFrame(userSocket, "agent usage broadcast", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "agent.usage");
      hostSocket.send(JSON.stringify({
        t: "agent.usage",
        channelId: channel.id,
        agent: "routing-agent",
        requesterId: userId,
        tokensIn: 321,
        tokensOut: 87,
      }));
      expect(await usageBroadcast).toMatchObject({
        t: "agent.usage", channelId: channel.id, agent: "routing-agent", requesterId: userId,
        tokensIn: 321, tokensOut: 87,
      });
      const usageRows = await db.select().from(agentUsage).where(eq(agentUsage.requesterId, userId));
      expect(usageRows).toHaveLength(1);
      expect(usageRows[0]).toMatchObject({ tokensIn: 321, tokensOut: 87, hostId: host.id });

      const [root] = await db.select({ id: messages.id }).from(messages)
        .where(and(eq(messages.channelId, channel.id), eq(messages.authorKind, "user")));
      if (!root) throw new Error("Thread root was not persisted");
      const invalidThread = nextWebSocketFrame(userSocket, "cross-channel thread rejection", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "error");
      userSocket.send(JSON.stringify({
        t: "msg", channelId: typedChannels[0]!.id, threadId: root.id, text: "wrong channel",
      }));
      expect(await invalidThread).toMatchObject({ code: "invalid_thread" });

      const expectInvalidRoot = async (socket: WebSocket, frame: object) => {
        const rejected = nextWebSocketFrame(socket, "invalid thread root", (result) =>
          typeof result === "object" && result !== null && "code" in result && result.code === "invalid_thread");
        socket.send(JSON.stringify(frame));
        await rejected;
      };
      await expectInvalidRoot(userSocket, { t: "msg", channelId: channel.id, threadId: randomUUID(), text: "missing" });
      await expectInvalidRoot(hostSocket, { t: "reply", channelId: typedChannels[0]!.id,
        agent: "routing-agent", threadId: root.id, text: "wrong channel" });

      const legacyHost = (await app.inject({ method: "POST", url: "/api/hosts", headers: { cookie },
        payload: { machine: "legacy" } })).json<{ id: string; token: string }>();
      const legacy = await connectWebSocket(url);
      hostSockets.push(legacy);
      const legacyReady = nextWebSocketFrame(legacy, "legacy registration", value =>
        typeof value === "object" && value !== null && "t" in value && value.t === "host.registered");
      legacy.send(JSON.stringify({ t: "host", token: legacyHost.token, machine: "legacy", agents: ["routing-agent"] }));
      await legacyReady;
      await db.update(agentHosts).set({ priority: 0 }).where(eq(agentHosts.hostId, legacyHost.id));
      const legacyTasks: string[] = [];
      legacy.on("message", (raw: RawData) => {
        const frame = JSON.parse(raw.toString());
        if (frame.t === "task") legacyTasks.push(frame.text);
      });
      const threadedTask = nextWebSocketFrame(hostSocket, "threaded task", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "task");
      userSocket.send(JSON.stringify({
        t: "msg", channelId: channel.id, threadId: root.id, text: "@routing-agent follow up",
      }));
      expect(await threadedTask).toMatchObject({ channelId: channel.id, threadId: root.id });

      const threadedReply = nextWebSocketFrame(userSocket, "threaded reply", (frame) =>
        typeof frame === "object" && frame !== null && "threadId" in frame && frame.threadId === root.id);
      hostSocket.send(JSON.stringify({
        t: "reply", channelId: channel.id, threadId: root.id, agent: "routing-agent", text: "thread complete",
      }));
      expect(await threadedReply).toMatchObject({ t: "msg", id: expect.any(String), text: "thread complete" });
      const threadHistory = await inject({
        url: `/api/channels/${channel.id}/messages?threadId=${root.id}`, headers: { cookie },
      });
      expect(threadHistory.statusCode).toBe(200);
      expect(threadHistory.json<Array<{ body: string }>>().map(({ body }) => body))
        .toEqual(["@routing-agent follow up", "thread complete"]);

      const extension = await inject({
        method: "POST", url: `/api/servers/${server.id}/extensions`, headers: { cookie },
        payload: {
          slug: "notes-adapter", name: "Notes Adapter", version: "1.0.0", protocolVersion: 1,
          operatingSystems: ["linux"], capabilities: ["resource.read", "snapshot.create"],
          resources: [{ type: "document", extensions: [".txt"] }], snapshotFormat: "metadata-json",
        },
      });
      expect(extension.statusCode).toBe(201);
      const manifestId = extension.json<{ id: string }>().id;
      const adapterId = randomUUID();
      const sessionId = randomUUID();
      const resourceId = randomUUID();
      const snapshotId = randomUUID();
      const approvalUrl = `/api/hosts/${host.id}/extensions/${manifestId}/approval`;
      const sendAdapter = async (socket: WebSocket, frame: object) => {
        const response = nextWebSocketFrame(socket, "adapter response", (value) =>
          typeof value === "object" && value !== null && "t" in value && (value.t === "adapter.ack" || value.t === "error"));
        socket.send(JSON.stringify(frame));
        return response;
      };

      const adapterRegistration = { t: "adapter.register", adapterId, manifestId, protocolVersion: 1 };
      expect(await sendAdapter(hostSocket, adapterRegistration)).toMatchObject({ code: "adapter_denied" });
      expect((await inject({
        method: "PUT", url: approvalUrl, headers: { cookie }, payload: { capabilities: ["resource.read"] },
      })).statusCode).toBe(200);
      expect(await sendAdapter(hostSocket, adapterRegistration)).toMatchObject({ action: "register", id: adapterId });
      expect(await sendAdapter(hostSocket, { t: "adapter.session.start", adapterId, sessionId, channelId: channel.id }))
        .toMatchObject({ action: "session.start", id: sessionId });

      const resourceFrame = { t: "adapter.resource", sessionId, resourceId, resourceType: "document", extension: ".txt", byteLength: 42 };
      expect(await sendAdapter(hostSocket, { ...resourceFrame, extension: ".exe" })).toMatchObject({ code: "adapter_denied" });
      expect(await sendAdapter(hostSocket, resourceFrame)).toMatchObject({ action: "resource", id: resourceId });
      const snapshotFrame = {
        t: "adapter.snapshot", sessionId, resourceId, snapshotId, format: "metadata-json",
        sha256: "a".repeat(64), byteLength: 42,
      };
      expect(await sendAdapter(hostSocket, snapshotFrame)).toMatchObject({ code: "adapter_denied" });
      expect((await inject({
        method: "PUT", url: approvalUrl, headers: { cookie }, payload: { capabilities: ["resource.read", "snapshot.create"] },
      })).statusCode).toBe(200);
      expect(await sendAdapter(hostSocket, snapshotFrame)).toMatchObject({ action: "snapshot", id: snapshotId });
      expect(await sendAdapter(hostSocket, { ...snapshotFrame, sha256: "b".repeat(64) })).toMatchObject({ code: "adapter_conflict" });
      expect((await inject({ method: "DELETE", url: approvalUrl, headers: { cookie } })).statusCode).toBe(204);
      expect(await sendAdapter(hostSocket, resourceFrame)).toMatchObject({ code: "adapter_denied" });
      const child = threadHistory.json<Array<{ id: string }>>()[0]!;
      await expectInvalidRoot(userSocket, { t: "msg", channelId: channel.id, threadId: child.id, text: "nested" });
      const preferred = nextWebSocketFrame(legacy, "top-level legacy routing", value =>
        typeof value === "object" && value !== null && "t" in value && value.t === "task");
      userSocket.send(JSON.stringify({ t: "msg", channelId: channel.id, text: "@routing-agent top level" }));
      await preferred;
      expect(legacyTasks).toEqual(["@routing-agent top level"]);

      const oldHostClosed = new Promise<number>((resolve) => {
        hostSocket.once("close", (code) => resolve(code));
      });
      const rotated = await inject({
        method: "POST",
        url: `/api/hosts/${host.id}/rotate`,
        headers: { cookie },
      });
      expect(rotated.statusCode).toBe(200);
      const replacement = rotated.json<{ token: string }>();
      expect(await oldHostClosed).toBe(1008);

      const replacementSocket = await connectWebSocket(url);
      hostSockets.push(replacementSocket);
      const replacementRegistered = nextWebSocketFrame(replacementSocket, "rotated host registration", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "host.registered");
      replacementSocket.send(JSON.stringify({
        t: "host",
        token: replacement.token,
        machine: "routing test host",
        agents: ["routing-agent"],
      }));
      expect(await replacementRegistered).toMatchObject({ t: "host.registered", hostId: host.id });
      expect((await inject({
        method: "PUT", url: approvalUrl, headers: { cookie }, payload: { capabilities: ["resource.read"] },
      })).statusCode).toBe(200);
      expect(await sendAdapter(replacementSocket, resourceFrame)).toMatchObject({ code: "adapter_denied" });
    } finally {
      for (const socket of hostSockets) socket.terminate();
      userSocket.terminate();
    }

    const history = await inject({
      method: "GET",
      url: `/api/channels/${channel.id}/messages`,
      headers: { cookie },
    });
    expect(history.statusCode).toBe(200);
    const persistedMessages = history.json<Array<{ body: string; authorKind: string }>>();
    expect(persistedMessages).toHaveLength(3);
    const messageSources = await db.select().from(knowledgeSources).where(and(
      eq(knowledgeSources.channelId, channel.id), eq(knowledgeSources.type, "message.posted"),
    ));
    expect(messageSources).toHaveLength(5);
    expect(messageSources.map(({ event }) => event)).toEqual(expect.arrayContaining([
      expect.objectContaining({ author: { kind: "person", id: userId } }),
      expect.objectContaining({ author: expect.objectContaining({ kind: "agent" }) }),
    ]));
    const root = history.json<Array<{ id: string; body: string }>>().find(row => row.body.includes("inspect this"));
    const source = messageSources.find(row => row.sourceId === root?.id);
    expect(source?.event).toMatchObject({ mentionedAgentIds: [agentResponse.json().id] });
    expect(JSON.stringify(messageSources)).not.toContain("inspect this");
    const evidence = await db.select({ relation: knowledgeEdges.relation }).from(knowledgeEdgeSources)
      .innerJoin(knowledgeEdges, eq(knowledgeEdges.id, knowledgeEdgeSources.edgeId))
      .where(eq(knowledgeEdgeSources.sourceId, source!.id));
    expect(evidence.filter(edge => edge.relation === "mentioned_in")).toHaveLength(1);
    expect(JSON.stringify(messageSources)).not.toContain("follow up");

    expect(persistedMessages).toEqual(expect.arrayContaining([
      expect.objectContaining({ authorKind: "user", body: "@routing-agent @routing-agent @foreign-only @unknown inspect this" }),
      expect.objectContaining({ authorKind: "agent", body: "completed" }),
    ]));
  }, 30_000);

  it("routes only to a consenting live host and fails over by priority after heartbeat expiry", async () => {
    const { userId } = fixture;
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Failover workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const channel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "failover" },
    });
    const { id: channelId } = channel.json<{ id: string }>();
    const [peer] = await db.insert(users).values({ githubId: randomUUID(), handle: "failover-host-owner" }).returning();
    await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers, payload: { userId: peer!.id },
    });
    const [agent] = await db.insert(agents).values({ serverId, ownerId: userId, name: "scout", role: "Review" }).returning();
    const ownerToken = randomBytes(32).toString("base64url");
    const peerToken = randomBytes(32).toString("base64url");
    const [fallback, primary] = await db.insert(hosts).values([
      { ownerId: userId, machineLabel: "Fallback", tokenHash: hashSecret(ownerToken) },
      { ownerId: peer!.id, machineLabel: "Primary", tokenHash: hashSecret(peerToken) },
    ]).returning();

    const fallbackSocket = await app.injectWS("/ws");
    const unconfirmed = await app.injectWS("/ws");
    const requester = await app.injectWS("/ws");
    let primarySocket: WebSocket | undefined;
    const observed: string[] = [];
    fallbackSocket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as { t: string; text?: string };
      if (frame.t === "task" && frame.text) observed.push(frame.text);
    });
    async function register(socket: WebSocket, token: string, agentName: string) {
      const ready = nextWebSocketFrame(socket, "host consent registration", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "host.registered");
      socket.send(JSON.stringify({ t: "host", token, machine: "test failover host", agents: [agentName] }));
      await ready;
    }
    function prompt(socket: WebSocket, text: string) {
      const forwarded = nextWebSocketFrame(socket, "routed job", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "task");
      requester.send(JSON.stringify({ t: "msg", channelId, text }));
      return forwarded;
    }
    try {
      await register(fallbackSocket, ownerToken, "scout");
      await register(unconfirmed, peerToken, "other");
      const [oldRegistration] = await db.select({ connectionId: hosts.connectionId }).from(hosts).where(eq(hosts.id, primary!.id));
      expect(oldRegistration?.connectionId).toBeTruthy();
      expect((await inject({
        method: "POST", url: `/api/agents/${agent!.id}/hosts`, headers, payload: { hostId: primary!.id, priority: 10 },
      })).statusCode).toBe(201);
      const initialized = nextWebSocketFrame(requester, "requester initialization", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "init");
      requester.send(JSON.stringify({ t: "hello", session: sessionSecret }));
      await initialized;
      const first = "@scout @scout review the first draft";
      expect(await prompt(fallbackSocket, first)).toMatchObject({ agent: "scout", text: first });

      primarySocket = await app.injectWS("/ws");
      await register(primarySocket, peerToken, "scout");
      await deactivateHost(primary!.id, oldRegistration!.connectionId!);
      const [current] = await db.select().from(hosts).where(eq(hosts.id, primary!.id));
      expect(current?.status).toBe("online");
      expect(current?.connectionId).not.toBe(oldRegistration?.connectionId);
      expect(await prompt(primarySocket, "@scout use the preferred host")).toMatchObject({ agent: "scout" });
      const directory = await inject({ url: `/api/servers/${serverId}/agents`, headers });
      expect(directory.statusCode).toBe(200);
      expect(directory.json()).toEqual([expect.objectContaining({ id: agent!.id, connectedHosts: 2 })]);
      const assignments = await inject({ url: `/api/agents/${agent!.id}/hosts`, headers });
      expect(assignments.statusCode).toBe(200);
      expect(assignments.json()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: primary!.id, priority: 10, ready: true }),
        expect.objectContaining({ id: fallback!.id, priority: 100, ready: true }),
      ]));
      expect(assignments.body).not.toContain("tokenHash");
      const expiry = new Date(Date.now() + config.hostHeartbeatTimeoutMs + 5_000);
      await db.update(hosts).set({ lastSeenAt: expiry }).where(eq(hosts.id, fallback!.id));
      const expired = new Promise<number>((resolve) => primarySocket!.once("close", resolve));
      expect(await expireStaleHosts(expiry)).toContain(primary!.id);
      await expect(expired).resolves.toBe(4001);
      expect(await prompt(fallbackSocket, "@scout use the remaining host")).toMatchObject({ agent: "scout" });
      const afterExpiry = await inject({ url: `/api/servers/${serverId}/agents`, headers });
      expect(afterExpiry.json()).toEqual([expect.objectContaining({ id: agent!.id, connectedHosts: 1 })]);
      expect(observed).toEqual([first, "@scout use the remaining host"]);
    } finally {
      requester.terminate();
      fallbackSocket.terminate();
      unconfirmed.terminate();
      primarySocket?.terminate();
    }
  }, 30_000);

  it("rotates host tokens and expires hosts that miss heartbeats", async () => {
    const { userId } = fixture;
    const cookie = `session=${sessionSecret}`;
    const hostResponse = await inject({
      method: "POST",
      url: "/api/hosts",
      headers: { cookie },
      payload: { machine: "integration host" },
    });
    expect(hostResponse.statusCode).toBe(201);
    const createdHost = hostResponse.json<{ id: string; token: string }>();
    const storedBeforeRotation = await db.select().from(hosts).where(eq(hosts.id, createdHost.id)).limit(1);
    expect(storedBeforeRotation[0]?.tokenHash).toBe(hashSecret(createdHost.token));

    const rotationResponse = await inject({
      method: "POST",
      url: `/api/hosts/${createdHost.id}/rotate`,
      headers: { cookie },
    });
    expect(rotationResponse.statusCode).toBe(200);
    const rotatedHost = rotationResponse.json<{ id: string; token: string }>();
    expect(rotatedHost.token).not.toBe(createdHost.token);
    const storedAfterRotation = await db.select().from(hosts).where(eq(hosts.id, createdHost.id)).limit(1);
    expect(storedAfterRotation[0]?.tokenHash).toBe(hashSecret(rotatedHost.token));

    const [staleHost] = await db.insert(hosts).values({
      ownerId: userId,
      machineLabel: "stale integration host",
      tokenHash: hashSecret(randomBytes(32).toString("base64url")),
      status: "online",
      lastSeenAt: new Date(Date.now() - 120_000),
    }).returning();
    if (!staleHost) throw new Error("Could not seed stale host");
    const expiredIds = await expireStaleHosts(new Date());
    expect(expiredIds).toContain(staleHost.id);
    const storedStaleHost = await db.select().from(hosts).where(eq(hosts.id, staleHost.id)).limit(1);
    expect(storedStaleHost[0]?.status).toBe("offline");

    const revokeResponse = await inject({
      method: "DELETE",
      url: `/api/hosts/${createdHost.id}`,
      headers: { cookie },
    });
    expect(revokeResponse.statusCode).toBe(200);
    const rejectedRotation = await inject({
      method: "POST",
      url: `/api/hosts/${createdHost.id}/rotate`,
      headers: { cookie },
    });
    expect(rejectedRotation.statusCode).toBe(409);
  }, 30_000);
}
