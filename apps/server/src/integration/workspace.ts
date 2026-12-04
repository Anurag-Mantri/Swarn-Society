import WebSocket, { type RawData } from "ws";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { and, eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { config } from "../config.js";
import { db, pool } from "../db/index.js";
import { knowledgeSources } from "../db/knowledge-schema.js";
import { channels, memberRoles, members, messages, roles, sessions, users } from "../db/schema.js";
import { app } from "../index.js";
import { storeKnowledgeEvent } from "../knowledge/storage.js";
import { permissions } from "../permissions.js";
import { hashSecret } from "../security.js";
import type { ScenarioFixture } from "./fixture.js";
import { nextWebSocketFrame } from "./websocket.js";

export function registerWorkspaceScenarios(fixture: ScenarioFixture) {
  const { inject, sessionSecret } = fixture;

  it("keeps delegated role creation and grants inside the administrator’s permissions", async () => {
    const { userId } = fixture;
    const owner = { cookie: `session=${sessionSecret}` };
    const create = await inject({
      method: "POST", url: "/api/servers", headers: owner, payload: { name: "Delegated role boundaries" },
    });
    const { id: serverId } = create.json<{ id: string }>();
    const workspace = `/api/servers/${serverId}`;
    const createRole = (name: string, grants: number, headers = owner) => inject({
      method: "POST", url: `${workspace}/roles`, headers, payload: { name, permissions: grants },
    });
    const grant = (memberId: string, roleId: string | undefined, headers = owner) => inject({
      method: "POST", url: `${workspace}/members`, headers, payload: { userId: memberId, roleId },
    });
    const [delegate, recipient] = await db.insert(users).values([
      { githubId: randomUUID(), handle: "role-delegate" },
      { githubId: randomUUID(), handle: "role-recipient" },
    ]).returning();
    const delegateSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: delegate!.id, secretHash: hashSecret(delegateSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    const delegated = { cookie: `session=${delegateSecret}` };
    const [ownerRole] = await db.select({ id: roles.id }).from(roles)
      .where(and(eq(roles.serverId, serverId), eq(roles.name, "Owner")));
    const administer = await createRole("Delegated administrator", permissions.readMessages | permissions.manageRoles | permissions.manageMembers);
    const privileged = await createRole("Manage agents", permissions.manageAgents);
    expect(administer.statusCode).toBe(201);
    expect(privileged.statusCode).toBe(201);
    expect((await grant(delegate!.id, administer.json<{ id: string }>().id)).statusCode).toBe(201);

    expect((await createRole("Out of scope", permissions.manageAgents, delegated)).statusCode).toBe(403);
    expect((await grant(recipient!.id, privileged.json<{ id: string }>().id, delegated)).statusCode).toBe(403);
    expect((await grant(recipient!.id, undefined, delegated)).statusCode).toBe(403);
    expect((await grant(recipient!.id, ownerRole!.id, delegated)).statusCode).toBe(403);
    expect((await grant(delegate!.id, ownerRole!.id, delegated)).statusCode).toBe(403);
    expect((await grant(recipient!.id, ownerRole!.id, owner)).statusCode).toBe(403);

    // Workspace ownership still follows the workspace record when an old row assigns Owner.
    await db.insert(memberRoles).values({ serverId, userId: delegate!.id, roleId: ownerRole!.id });
    const access = await inject({ url: `${workspace}/access`, headers: delegated });
    expect(access.json()).toMatchObject({
      permissions: permissions.readMessages | permissions.manageRoles | permissions.manageMembers,
    });
    const reader = await createRole("Reader", permissions.readMessages, delegated);
    expect(reader.statusCode).toBe(201);
    const { id: readerRoleId } = reader.json<{ id: string }>();
    expect((await grant(recipient!.id, readerRoleId, delegated)).statusCode).toBe(201);
    const revoke = (memberId: string, roleId: string, headers = owner) => inject({
      method: "DELETE", url: `${workspace}/members/${memberId}/roles/${roleId}`, headers,
    });
    expect((await revoke(recipient!.id, readerRoleId, delegated)).statusCode).toBe(403);
    expect((await revoke(userId, ownerRole!.id)).statusCode).toBe(403);
    expect((await revoke(recipient!.id, readerRoleId)).statusCode).toBe(204);
    expect((await revoke(recipient!.id, readerRoleId)).statusCode).toBe(204);
    const remaining = await inject({ url: `${workspace}/members`, headers: owner });
    expect(remaining.json()).toContainEqual({ id: recipient!.id, handle: "role-recipient", roleIds: [] });
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("update roles set permissions = $1 where id = $2", [permissions.readMessages, administer.json<{ id: string }>().id]);
      const pending = Promise.resolve(createRole("After revocation", permissions.readMessages, delegated));
      const { rows: [backend] } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
      await vi.waitFor(async () => {
        const waiting = await pool.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [backend!.pid]);
        expect(waiting.rowCount).toBeGreaterThan(0);
      });
      await client.query("commit");
      expect((await pending).statusCode).toBe(403);
    } finally {
      await client.query("rollback");
      client.release();
    }
    expect((await revoke(delegate!.id, administer.json<{ id: string }>().id)).statusCode).toBe(204);
    expect((await grant(recipient!.id, readerRoleId, delegated)).statusCode).toBe(403);
  });

  it("creates a server and channel, then reads persisted messages only for members", async () => {
    const { userId } = fixture;
    const cookie = `session=${sessionSecret}`;
    const serverResponse = await inject({
      method: "POST",
      url: "/api/servers",
      headers: { cookie },
      payload: { name: "Integration workspace" },
    });
    expect(serverResponse.statusCode).toBe(201);
    const server = serverResponse.json<{ id: string }>();

    const channelResponse = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/channels`,
      headers: { cookie },
      payload: { name: "general" },
    });
    expect(channelResponse.statusCode).toBe(201);
    const channel = channelResponse.json<{ id: string }>();

    const directory = await inject({ url: "/api/servers", headers: { cookie } });
    expect(directory.statusCode).toBe(200);
    expect(directory.json()).toContainEqual({ id: server.id, name: "Integration workspace", ownerId: userId });
    expect((await inject({ url: "/api/servers" })).statusCode).toBe(401);

    const origin = new URL(config.githubCallbackUrl).origin;
    const invalidSocket = await app.injectWS("/ws", { headers: { cookie, origin: "https://invalid.example" } });
    const invalidConnection = new Promise<number>((resolve) => invalidSocket.once("close", resolve));
    invalidSocket.send(JSON.stringify({ t: "hello" }));
    expect(await invalidConnection).toBe(1008);

    const browserSocket = await app.injectWS("/ws", { headers: { cookie, origin } });
    try {
      const ready = nextWebSocketFrame(browserSocket, "browser initialization", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "init");
      browserSocket.send(JSON.stringify({ t: "hello" }));
      expect(await ready).toMatchObject({
        channels: expect.arrayContaining([{ id: channel.id, name: "general", kind: "text", serverId: server.id }]),
      });
    } finally {
      browserSocket.terminate();
    }

    await db.insert(messages).values({
      channelId: channel.id,
      authorKind: "user",
      authorId: userId,
      body: "persisted from Postgres",
    });
    const historyResponse = await inject({
      method: "GET",
      url: `/api/channels/${channel.id}/messages`,
      headers: { cookie },
    });
    expect(historyResponse.statusCode).toBe(200);
    expect(historyResponse.json<Array<{ body: string }>>().map(({ body }) => body))
      .toEqual(["persisted from Postgres"]);

    const [outsider] = await db.insert(users).values({ githubId: "integration-outsider", handle: "outsider" }).returning();
    if (!outsider) throw new Error("Could not seed integration outsider");
    const outsiderSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: outsider.id,
      secretHash: hashSecret(outsiderSecret),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const roleResponse = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/roles`,
      headers: { cookie },
      payload: { name: "No message access", permissions: 0 },
    });
    expect(roleResponse.statusCode).toBe(201);
    const role = roleResponse.json<{ id: string }>();

    const memberResponse = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/members`,
      headers: { cookie },
      payload: { userId: outsider.id, roleId: role.id },
    });
    expect(memberResponse.statusCode).toBe(201);

    const filesUrl = `/api/servers/${server.id}/files`;
    const file = await inject({
      method: "POST", url: filesUrl, headers: { cookie }, payload: { path: "src/main.ts" },
    });
    expect(file.statusCode).toBe(201);
    expect(file.json()).toMatchObject({ path: "src/main.ts" });
    const fileList = await inject({ url: filesUrl, headers: { cookie } });
    expect(fileList.json()).toEqual([file.json()]);
    const [fileSource] = await db.select().from(knowledgeSources)
      .where(eq(knowledgeSources.sourceId, `created:${file.json<{ id: string }>().id}`));
    expect(fileSource).toMatchObject({ serverId: server.id, channelId: null, type: "file.changed" });
    const snapshot = await inject({ url: `${filesUrl}/snapshot`, headers: { cookie } });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.headers["cache-control"]).toBe("no-store");
    expect(snapshot.json()).toEqual({ serverId: server.id, files: [{ path: "src/main.ts", content: "" }] });
    expect((await inject({
      url: `${filesUrl}/snapshot`, headers: { cookie: `session=${outsiderSecret}` },
    })).statusCode).toBe(403);
    expect((await inject({
      method: "POST", url: filesUrl, headers: { cookie }, payload: { path: "SRC" },
    })).statusCode).toBe(409);
    expect((await inject({
      method: "POST", url: filesUrl, headers: { cookie }, payload: { path: "../private.txt" },
    })).statusCode).toBe(400);
    expect((await inject({
      url: filesUrl, headers: { cookie: `session=${outsiderSecret}` },
    })).statusCode).toBe(403);

    const outsiderHistory = await inject({
      method: "GET",
      url: `/api/channels/${channel.id}/messages`,
      headers: { cookie: `session=${outsiderSecret}` },
    });
    expect(outsiderHistory.statusCode).toBe(403);

    const outsiderChannel = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/channels`,
      headers: { cookie: `session=${outsiderSecret}` },
      payload: { name: "forbidden" },
    });
    expect(outsiderChannel.statusCode).toBe(403);

    const readerRoleResponse = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/roles`,
      headers: { cookie },
      payload: { name: "Participant", permissions: 7 },
    });
    expect(readerRoleResponse.statusCode).toBe(201);
    const readerRole = readerRoleResponse.json<{ id: string; permissions: number }>();
    const addReader = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/members`,
      headers: { cookie },
      payload: { userId: outsider.id, roleId: readerRole.id },
    });
    expect(addReader.statusCode).toBe(201);
    const outsiderHeaders = { cookie: `session=${outsiderSecret}` };
    const adminContext = await inject({ url: `/api/servers/${server.id}/access`, headers: { cookie } });
    expect(adminContext.statusCode).toBe(200);
    expect(adminContext.json()).toMatchObject({
      channels: expect.arrayContaining([expect.objectContaining({ id: channel.id })]),
    });
    const readerContext = await inject({ url: `/api/servers/${server.id}/access`, headers: outsiderHeaders });
    expect(readerContext.json()).toEqual({ permissions: readerRole.permissions, channels: [] });
    const memberDirectory = `/api/servers/${server.id}/members`;
    expect((await inject({ url: memberDirectory, headers: outsiderHeaders })).statusCode).toBe(403);
    const memberList = await inject({ url: memberDirectory, headers: { cookie } });
    expect(memberList.statusCode).toBe(200);
    expect(memberList.json()).toEqual(expect.arrayContaining([expect.objectContaining({
      id: outsider.id, roleIds: expect.arrayContaining([readerRole.id]),
    })]));

    const historyUrl = `/api/channels/${channel.id}/messages`;
    const restrictionsUrl = `/api/channels/${channel.id}/role-restrictions`;
    const restrictionUrl = `${restrictionsUrl}/${role.id}`;
    expect((await inject({ url: historyUrl, headers: outsiderHeaders })).statusCode).toBe(200);
    expect((await inject({
      method: "PUT", url: restrictionUrl, headers: outsiderHeaders, payload: { denied: 1 },
    })).statusCode).toBe(403);
    expect((await inject({
      method: "PUT", url: restrictionUrl, headers: { cookie }, payload: { denied: 8 },
    })).statusCode).toBe(400);
    expect((await inject({
      method: "PUT", url: restrictionUrl, headers: { cookie }, payload: { denied: 1 },
    })).statusCode).toBe(200);
    const listed = await inject({ url: restrictionsUrl, headers: { cookie } });
    expect(listed.json()).toEqual([{ roleId: role.id, denied: 1 }]);
    expect((await inject({ url: historyUrl, headers: outsiderHeaders })).statusCode).toBe(403);
    expect((await inject({ url: historyUrl, headers: { cookie } })).statusCode).toBe(200);
    const hiddenGraphSource = await storeKnowledgeEvent({
      type: "message.posted", sourceId: "private-test-graph-message", occurredAt: new Date().toISOString(),
      serverId: server.id, channelId: channel.id, messageId: "00000000-0000-4000-8000-000000000001",
      author: { kind: "person", id: userId },
    });
    const knowledgeUrl = `/api/servers/${server.id}/knowledge`;
    const ownerGraph = await inject({ url: knowledgeUrl, headers: { cookie } });
    expect(ownerGraph.json()).toMatchObject({
      sources: expect.arrayContaining([expect.objectContaining({ id: hiddenGraphSource.sourceId })]),
    });
    expect((await inject({ url: `${knowledgeUrl}/reviews`, headers: outsiderHeaders })).statusCode).toBe(403);
    const restrictedGraph = await inject({ url: knowledgeUrl, headers: outsiderHeaders });
    expect(restrictedGraph.statusCode).toBe(200);
    expect(restrictedGraph.json()).toMatchObject({
      sources: [expect.objectContaining({ channelId: null, type: "file.changed" })],
    });
    expect(JSON.stringify(restrictedGraph.json())).not.toContain(hiddenGraphSource.sourceId);
    expect((await inject({
      url: `${knowledgeUrl}?channelId=${channel.id}`, headers: outsiderHeaders,
    })).statusCode).toBe(403);
    const restrictedSocket = await app.injectWS("/ws");
    try {
      const initialized = nextWebSocketFrame(restrictedSocket, "restricted channel listing", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "init");
      restrictedSocket.send(JSON.stringify({ t: "hello", session: outsiderSecret }));
      expect(await initialized).toMatchObject({ t: "init", channels: [] });
    } finally {
      restrictedSocket.terminate();
    }
    expect((await inject({
      method: "PUT", url: restrictionUrl, headers: { cookie }, payload: { denied: 0 },
    })).statusCode).toBe(200);
    expect((await inject({ url: historyUrl, headers: outsiderHeaders })).statusCode).toBe(200);

    const agentResponse = await inject({
      method: "POST",
      url: `/api/servers/${server.id}/agents`,
      headers: { cookie },
      payload: { name: "shared-agent" },
    });
    expect(agentResponse.statusCode).toBe(201);
    const agent = agentResponse.json<{ id: string }>();
    const outsiderHostResponse = await inject({
      method: "POST",
      url: "/api/hosts",
      headers: { cookie: `session=${outsiderSecret}` },
      payload: { machine: "outsider host" },
    });
    expect(outsiderHostResponse.statusCode).toBe(201);
    const outsiderHost = outsiderHostResponse.json<{ id: string }>();
    const allowHostResponse = await inject({
      method: "POST",
      url: `/api/agents/${agent.id}/hosts`,
      headers: { cookie },
      payload: { hostId: outsiderHost.id },
    });
    expect(allowHostResponse.statusCode).toBe(201);
    const otherWorkspace = await inject({ method: "POST", url: "/api/servers", headers: { cookie },
      payload: { name: "Other workspace" } });
    const otherRole = await inject({ method: "POST", headers: { cookie },
      url: `/api/servers/${otherWorkspace.json().id}/roles`, payload: { name: "Foreign", permissions: 7 } });
    expect((await inject({ method: "PUT", url: `${restrictionsUrl}/${otherRole.json().id}`,
      headers: { cookie }, payload: { denied: 1 } })).statusCode).toBe(404);

    const ownerSocket = await app.injectWS("/ws");
    const memberSocket = await app.injectWS("/ws");
    const hostSocket = await app.injectWS("/ws");
    const exchange = (socket: WebSocket, send: object, match: Record<string, unknown>) => {
      const received = nextWebSocketFrame(socket, JSON.stringify(match), (value) =>
        typeof value === "object" && value !== null &&
        Object.entries(match).every(([key, expected]) => Reflect.get(value, key) === expected));
      socket.send(JSON.stringify(send));
      return received;
    };
    const restrict = async (denied: number) => {
      expect((await inject({ method: "PUT", url: restrictionUrl, headers: { cookie }, payload: { denied } })).statusCode).toBe(200);
    };
    const tasks: string[] = [];
    const broadcasts: string[] = [];
    hostSocket.on("message", (raw: RawData) => {
      const frame = JSON.parse(raw.toString());
      if (frame.t === "task") tasks.push(frame.text);
    });
    memberSocket.on("message", (raw: RawData) => {
      const frame = JSON.parse(raw.toString());
      if (frame.t === "msg") broadcasts.push(frame.text);
    });
    try {
      await exchange(ownerSocket, { t: "hello", session: sessionSecret }, { t: "init" });
      await exchange(memberSocket, { t: "hello", session: outsiderSecret }, { t: "init" });
      await exchange(hostSocket, { t: "host", token: outsiderHostResponse.json().token,
        agents: ["shared-agent"], machine: "outsider host" }, { t: "host.registered" });
      // Wait for the handler's final permission decision, including routing after broadcast.
      const send = async (socket: WebSocket, text: string) => {
        const diagnostics = diagnosticsChannel("swarmroom.websocket.frame_processed");
        let done!: () => void;
        const completed = new Promise<void>(resolve => { done = resolve; });
        const listener = (type: unknown) => { if (type === "msg") done(); };
        diagnostics.subscribe(listener);
        try {
          socket.send(JSON.stringify({ t: "msg", channelId: channel.id, text }));
          await completed;
        } finally {
          diagnostics.unsubscribe(listener);
        }
      };
      await restrict(2);
      await send(memberSocket, "denied-send");
      const deniedHistory = await inject({ url: historyUrl, headers: outsiderHeaders });
      expect(deniedHistory.json<Array<{ body: string }>>().map(row => row.body)).not.toContain("denied-send");
      await restrict(4);
      await send(memberSocket, "@shared-agent denied-invoke");
      const allowedHistory = await inject({ url: historyUrl, headers: outsiderHeaders });
      expect(allowedHistory.json<Array<{ body: string }>>().map(row => row.body)).toContain("@shared-agent denied-invoke");
      expect(tasks).toEqual([]);
      await restrict(1);
      await send(ownerSocket, "@shared-agent hidden");
      expect(broadcasts).not.toContain("@shared-agent hidden");
      await exchange(hostSocket, { t: "reply", channelId: channel.id, agent: "shared-agent", text: "denied-reply" },
        { code: "unauthorized_reply" });
      await exchange(hostSocket, { t: "agent.usage", channelId: channel.id, agent: "shared-agent",
        requesterId: userId, tokensIn: 1, tokensOut: 1 }, { code: "unauthorized_usage" });
      await restrict(0);
      await send(ownerSocket, "@shared-agent visible");
      await vi.waitFor(() => {
        expect(tasks).toEqual(["@shared-agent visible"]);
        expect(broadcasts).toContain("@shared-agent visible");
      });
      expect(broadcasts).not.toContain("@shared-agent hidden");
      const history = await inject({ url: historyUrl, headers: outsiderHeaders });
      expect(history.json<Array<{ body: string }>>().map(row => row.body)).not.toContain("denied-send");
    } finally {
      ownerSocket.terminate();
      memberSocket.terminate();
      hostSocket.terminate();
    }

    const unauthorizedAllow = await inject({
      method: "POST",
      url: `/api/agents/${agent.id}/hosts`,
      headers: { cookie: `session=${outsiderSecret}` },
      payload: { hostId: outsiderHost.id },
    });
    expect(unauthorizedAllow.statusCode).toBe(403);

    const membership = await db.select().from(members)
      .where(and(eq(members.serverId, server.id), eq(members.userId, userId)));
    expect(membership).toHaveLength(1);
    expect((await db.select().from(channels).where(eq(channels.id, channel.id))).length).toBe(1);
  }, 30_000);

  it("counts unread channel roots with a monotonic scoped read cursor", async () => {
    const { userId } = fixture;
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Notifications workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    async function createChannel(name: string) {
      const channel = await inject({
        method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name },
      });
      return channel.json<{ id: string }>().id;
    }
    const channelId = await createChannel("readable");
    const privateId = await createChannel("private");
    const [reader] = await db.insert(users).values({ githubId: randomUUID(), handle: "notifications-reader" }).returning();
    const token = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: reader!.id, secretHash: hashSecret(token), expiresAt: new Date(Date.now() + 60_000),
    });
    const readerHeaders = { cookie: `session=${token}` };
    const unread = `/api/servers/${serverId}/unread`;
    expect((await inject({ url: unread, headers: readerHeaders })).statusCode).toBe(403);
    const role = await inject({
      method: "POST", url: `/api/servers/${serverId}/roles`, headers,
      payload: { name: "Notification reader", permissions: permissions.readMessages },
    });
    const { id: roleId } = role.json<{ id: string }>();
    await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers,
      payload: { userId: reader!.id, roleId },
    });
    await inject({
      method: "PUT", url: `/api/channels/${privateId}/role-restrictions/${roleId}`, headers,
      payload: { denied: permissions.readMessages },
    });

    const before = "00000000-0000-4000-8000-000000010001";
    const after = "00000000-0000-4000-8000-000000010002";
    const createdAt = new Date("2026-11-25T09:00:00Z");
    const base = { channelId, authorKind: "user", authorId: userId, body: "Message", createdAt };
    await db.insert(messages).values([{ ...base, id: before }, { ...base, id: after }]);
    const [reply, hidden] = await db.insert(messages).values([
      { ...base, threadId: before }, { ...base, channelId: privateId }, { ...base, authorId: reader!.id },
    ]).returning({ id: messages.id });

    const counts = async () => {
      const response = await inject({ url: unread, headers: readerHeaders });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<{ channelId: string; count: number }[]>();
    };
    const mark = (messageId: string, id = channelId) => inject({
      method: "POST", url: `/api/channels/${id}/read`, headers: readerHeaders, payload: { messageId },
    });
    expect(await counts()).toEqual([{ channelId, count: 2 }]);
    expect((await mark(reply!.id)).statusCode).toBe(404);
    expect((await mark(hidden!.id)).statusCode).toBe(404);
    expect((await mark(hidden!.id, privateId)).statusCode).toBe(403);
    expect((await mark(before)).statusCode).toBe(200);
    expect(await counts()).toEqual([{ channelId, count: 1 }]);
    expect((await mark(after)).statusCode).toBe(200);
    expect((await mark(before)).statusCode).toBe(200);
    expect(await counts()).toEqual([]);
    await db.insert(messages).values({ ...base, createdAt: new Date("2026-11-25T09:00:01Z") });
    expect(await counts()).toEqual([{ channelId, count: 1 }]);
  });
}
