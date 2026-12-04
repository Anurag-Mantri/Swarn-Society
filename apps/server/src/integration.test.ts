import { auditPageSchema, creditAccountPageSchema, creditLedgerSchema, hostExtensionApprovalRecordSchema, workspaceSnapshotBranch, type TaskBidRequest, type TaskRun, type TaskRunRequest, type VoiceTokenRequest } from "@swarmroom/protocol";
import Fastify, { type InjectOptions } from "fastify";
import cookiePlugin from "@fastify/cookie";
import { connect, createServer, type Socket } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import WebSocket, { type RawData } from "ws";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app, expireStaleHosts, flushHostStatusUpdates } from "./index.js";
import { config } from "./config.js";
import { createReadinessPool } from "./db/readiness.js";
import { healthRoutes } from "./routes/health.js";
import { db, pool } from "./db/index.js";
import { agentHosts, agentUsage, agents, channels, hosts, memberRoles, members, messages, oidcIdentities, roles, sessions, taskPosts, users } from "./db/schema.js";
import { knowledgeEdges, knowledgeEdgeSources, knowledgeSources } from "./db/knowledge-schema.js";
import { backfillKnowledgeGraph } from "./knowledge/backfill.js";
import { rebuildKnowledgeGraph } from "./knowledge/rebuild.js";
import { recordKnowledgeEvent, storeKnowledgeEvent } from "./knowledge/storage.js";
import { deactivateHost } from "./hosts/registration.js";
import { openOidcProvider } from "./auth/oidc-client.js";
import { workspaceOidcRoutes } from "./routes/oidc.js";
import { createMockOidcProvider } from "./test-support/oidc-provider.js";
import { permissions } from "./permissions.js";
import { hashSecret } from "./security.js";

// The integration suite drives every scenario against one in-process API.
vi.hoisted(() => vi.stubEnv("HTTP_RATE_LIMIT_PER_MINUTE", "1000"));
const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!databaseUrl);

function connectWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

function nextWebSocketFrame(
  socket: WebSocket,
  description: string,
  matches: (frame: unknown) => boolean,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${description}; received ${JSON.stringify(received)}`));
    }, 10_000);
    const received: unknown[] = [];
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    const onMessage = (raw: RawData) => {
      let frame: unknown;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      received.push(frame);
      if (!matches(frame)) return;
      cleanup();
      resolve(frame);
    };
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      reject(new Error(`WebSocket closed before ${description}: ${code} ${reason.toString()}`));
    };
    socket.on("message", onMessage);
    socket.once("close", onClose);
  });
}

integration("Postgres-backed server routes", () => {
  const sessionSecret = randomBytes(32).toString("base64url");
  let userId: string;
  let testAddress = 1;
  const inject = (options: InjectOptions) => app.inject({ ...options, remoteAddress: `127.0.0.${testAddress}` });

  // Each test uses its own simulated client IP so suite order cannot consume another test's rate limit.
  beforeEach(() => { testAddress += 1; });

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("Set TEST_DATABASE_URL to a disposable test database");
    const databaseName = new URL(databaseUrl).pathname.slice(1);
    if (!databaseName.endsWith("_test")) {
      throw new Error("Refusing to truncate a database whose name does not end in _test");
    }
    await migrate(db, { migrationsFolder: new URL("../drizzle", import.meta.url).pathname });
    await pool.query("TRUNCATE TABLE agent_usage, agent_hosts, agents, messages, channels, member_roles, members, roles, hosts, sessions, servers, users CASCADE");
    const [user] = await db.insert(users).values({ githubId: "integration-user", handle: "integration" }).returning();
    if (!user) throw new Error("Could not seed integration user");
    userId = user.id;
    await db.insert(sessions).values({
      userId,
      secretHash: hashSecret(sessionSecret),
      expiresAt: new Date(Date.now() + 60_000),
    });
  });

  afterAll(async () => {
    await app.close();
    await flushHostStatusUpdates();
    await pool.end();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports liveness and readiness with the PostgreSQL-backed control plane", async () => {
    const liveness = await inject({ url: "/live" });
    const readiness = await inject({ url: "/health" });
    expect(liveness.statusCode).toBe(200);
    expect(readiness.statusCode).toBe(200);
    expect(liveness.json()).toEqual({ ok: true });
    expect(readiness.json()).toEqual({ ok: true });
  });

  it.skipIf(process.platform === "win32")("drains connected hosts on control-plane shutdown", async () => {
    const hostResponse = await inject({
      method: "POST", url: "/api/hosts", headers: { cookie: `session=${sessionSecret}` },
      payload: { machine: "shutdown fixture" },
    });
    expect(hostResponse.statusCode).toBe(201);
    const { id, token } = hostResponse.json<{ id: string; token: string }>();

    const portReservation = createServer().listen(0, "127.0.0.1");
    await once(portReservation, "listening");
    const address = portReservation.address();
    portReservation.close();
    await once(portReservation, "close");
    if (!address || typeof address === "string") throw new Error("Could not reserve a test server port");
    const { port } = address;
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./main.ts", import.meta.url))], {
      env: { ...process.env, PORT: String(port) }, stdio: "ignore",
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", reject);
    });
    let hostSocket: WebSocket | undefined;
    try {
      const base = `127.0.0.1:${port}`;
      for (let attempt = 0; attempt < 50; attempt++) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        const response = await fetch(`http://${base}/live`, { signal: AbortSignal.timeout(500) }).catch(() => null);
        if (response?.ok) {
          hostSocket = await connectWebSocket(`ws://${base}/ws`);
          break;
        }
        await wait(100);
      }
      if (!hostSocket) throw new Error("The control plane did not start");
      const registered = nextWebSocketFrame(hostSocket, "shutdown host registration", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "host.registered");
      hostSocket.send(JSON.stringify({ t: "host", token, machine: "shutdown fixture", agents: ["shutdown-fixture"] }));
      expect(await registered).toMatchObject({ hostId: id });

      const closed = once(hostSocket, "close");
      child.kill("SIGTERM");
      await closed;
      expect(await exited).toEqual({ code: 0, signal: null });
      const [host] = await db.select({ status: hosts.status, connection: hosts.connectionId })
        .from(hosts).where(eq(hosts.id, id));
      expect(host).toEqual({ status: "offline", connection: null });
    } finally {
      hostSocket?.terminate();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  }, 25_000);

  it("reconnects readiness after a connected socket stops delivering PostgreSQL replies", async () => {
    const target = new URL(databaseUrl!);
    const sockets = new Set<Socket>();
    let firstUpstream: Socket | undefined;
    let connections = 0;
    const proxy = createServer(client => {
      const upstream = connect(Number(target.port || 5432), target.hostname);
      connections++;
      firstUpstream ??= upstream;
      for (const socket of [upstream, client]) {
        sockets.add(socket);
        socket.on("error", () => socket.destroy());
        socket.once("close", () => {
          sockets.delete(socket);
          client.destroy();
          upstream.destroy();
        });
      }
      client.pipe(upstream).pipe(client);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Database proxy did not bind.");
    const proxied = new URL(target);
    proxied.hostname = "127.0.0.1";
    proxied.port = String(address.port);
    const probe = createReadinessPool(proxied.href);
    const server = Fastify();
    try {
      await server.register(healthRoutes, { checkDatabase: () => probe.query("SELECT 1") });
      expect((await server.inject("/health")).statusCode).toBe(200);
      firstUpstream!.pause();
      await pool.query("SELECT 1");
      const stalled = await Promise.all([server.inject("/health"), server.inject("/health")]);
      expect(stalled.map(response => response.statusCode)).toEqual([503, 503]);
      expect(connections).toBe(1);
      expect((await server.inject("/health")).statusCode).toBe(200);
      expect(connections).toBe(2);
    } finally {
      await server.close();
      await probe.end();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
    }
  });

  it("keeps delegated role creation and grants inside the administrator’s permissions", async () => {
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

  it("validates OAuth state, verifies the GitHub profile and creates a hashed session", async () => {
    const start = await inject({ method: "GET", url: "/auth/github" });
    expect(start.statusCode).toBe(302);
    const stateHeader = start.headers["set-cookie"];
    const startCookies = Array.isArray(stateHeader) ? stateHeader : stateHeader ? [stateHeader] : [];
    const stateCookie = startCookies.find((cookie) => cookie.startsWith("oauth_state="));
    if (!stateCookie) throw new Error("OAuth state cookie was not set");
    const statePair = stateCookie.split(";")[0];
    if (!statePair) throw new Error("OAuth state cookie is invalid");
    const state = decodeURIComponent(statePair.slice("oauth_state=".length));
    const authorizeUrl = new URL(start.headers.location!);
    expect(authorizeUrl.searchParams.get("state")).toBe(state);

    const rejectedState = await inject({
      method: "GET",
      url: "/auth/github/callback?code=mock-code&state=wrong-state",
      headers: { cookie: statePair },
    });
    expect(rejectedState.statusCode).toBe(400);

    const mockedFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "mock-provider-token" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 987654321,
        login: "oauth-integration-user",
        avatar_url: "https://avatars.githubusercontent.com/u/987654321",
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    vi.stubGlobal("fetch", mockedFetch);

    const callback = await inject({
      method: "GET",
      url: `/auth/github/callback?code=mock-code&state=${encodeURIComponent(state)}`,
      headers: { cookie: statePair },
    });
    expect(callback.statusCode).toBe(302);
    expect(mockedFetch).toHaveBeenCalledTimes(2);

    const sessionHeader = callback.headers["set-cookie"];
    const callbackCookies = Array.isArray(sessionHeader) ? sessionHeader : sessionHeader ? [sessionHeader] : [];
    const sessionCookie = callbackCookies.find((cookie) => cookie.startsWith("session="));
    if (!sessionCookie) throw new Error("Session cookie was not set");
    const sessionPair = sessionCookie.split(";")[0];
    if (!sessionPair) throw new Error("Session cookie is invalid");
    const me = await inject({ method: "GET", url: "/api/me", headers: { cookie: sessionPair } });
    expect(me.statusCode).toBe(200);
    expect(me.json<{ handle: string }>().handle).toBe("oauth-integration-user");

    const persistedUser = await db.select().from(users).where(eq(users.githubId, "987654321")).limit(1);
    expect(persistedUser).toHaveLength(1);
    const persistedSession = await db.select().from(sessions).where(eq(sessions.userId, persistedUser[0]!.id)).limit(1);
    expect(persistedSession[0]?.secretHash).not.toContain("mock-provider-token");
  }, 30_000);

  it("creates a server and channel, then reads persisted messages only for members", async () => {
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

  it("routes WebSocket tasks only to the registered host and persists agent replies", async () => {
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

  it("allows one concurrent claim for an open task and restricts claims to owned agents", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Task board test" },
    });
    expect(workspace.statusCode).toBe(201);
    const { id: serverId } = workspace.json<{ id: string }>();
    const channelResponse = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "queue", kind: "task" },
    });
    expect(channelResponse.statusCode).toBe(201);
    const { id: channelId } = channelResponse.json<{ id: string }>();
    const url = `/api/channels/${channelId}/tasks`;
    expect((await inject({ url })).statusCode).toBe(401);
    expect((await inject({ method: "POST", url, headers, payload: { title: " " } })).statusCode).toBe(400);
    const posted = await inject({
      method: "POST", url, headers, payload: { title: "Review the docs", description: "Check task examples" },
    });
    expect(posted.statusCode).toBe(201);
    const task = posted.json<{ id: string }>();
    expect(task).toMatchObject({ channelId, createdBy: userId, title: "Review the docs", claimedByAgentId: null });

    const selectedAgents = [];
    for (const name of ["reviewer-a", "reviewer-b"]) {
      const created = await inject({
        method: "POST", url: `/api/servers/${serverId}/agents`, headers, payload: { name },
      });
      expect(created.statusCode).toBe(201);
      selectedAgents.push({ id: created.json<{ id: string }>().id, name });
    }
    const claimants = await inject({ url: `${url}/claimants`, headers });
    expect(claimants.json()).toEqual(selectedAgents);

    const [teammate] = await db.insert(users).values({ githubId: "task-claim-test", handle: "teammate" }).returning();
    if (!teammate) throw new Error("Could not create task channel member");
    const teammateSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: teammate.id, secretHash: hashSecret(teammateSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers, payload: { userId: teammate.id },
    })).statusCode).toBe(201);
    const firstAgent = selectedAgents[0]!;
    expect((await inject({
      method: "POST", url: `${url}/${task.id}/claim`, headers: { cookie: `session=${teammateSecret}` },
      payload: { agentId: firstAgent.id },
    })).statusCode).toBe(403);

    const claims = await Promise.all(selectedAgents.map(({ id: agentId }) => inject({
      method: "POST", url: `${url}/${task.id}/claim`, headers, payload: { agentId },
    })));
    expect(claims.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    const winner = claims.find(({ statusCode }) => statusCode === 200)?.json<{ claimedByAgentId: string }>();
    expect(winner).toBeDefined();
    const list = await inject({ url, headers });
    expect(list.json()).toEqual([expect.objectContaining({ id: task.id, ...winner, claimedAt: expect.any(String) })]);
    expect((await inject({
      method: "POST", url: `${url}/${task.id}/claim`, headers, payload: { agentId: winner?.claimedByAgentId },
    })).statusCode).toBe(200);
    const losingAgentId = selectedAgents.find(({ id }) => id !== winner?.claimedByAgentId)?.id;
    const duplicate = await inject({
      method: "POST", url, headers, payload: { title: "  REVIEW   THE docs  " },
    });
    expect(duplicate.statusCode).toBe(201);
    expect(duplicate.json()).toMatchObject({ intent: "review the docs" });
    const duplicateClaim = await inject({
      method: "POST", url: `${url}/${duplicate.json<{ id: string }>().id}/claim`, headers,
      payload: { agentId: losingAgentId },
    });
    expect(duplicateClaim.statusCode).toBe(409);
    expect(duplicateClaim.json()).toMatchObject({ error: expect.stringContaining("already working on this intent") });

    const otherChannel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers,
      payload: { name: "further-work", kind: "task" },
    });
    expect(otherChannel.statusCode).toBe(201);
    const otherUrl = `/api/channels/${otherChannel.json<{ id: string }>().id}/tasks`;
    const other = await inject({
      method: "POST", url: otherUrl, headers, payload: { title: "Cross-check the implementation", intent: "Regression checks" },
    });
    expect(other.statusCode).toBe(201);
    const otherClaimUrl = `${otherUrl}/${other.json<{ id: string }>().id}/claim`;
    const busyClaim = await inject({
      method: "POST", url: otherClaimUrl, headers, payload: { agentId: winner?.claimedByAgentId },
    });
    expect(busyClaim.statusCode).toBe(409);
    expect(busyClaim.json()).toMatchObject({ error: expect.stringContaining("active task") });
    expect((await inject({
      method: "POST", url: `${url}/${task.id}/resolve`, headers, payload: { resolution: "done" },
    })).statusCode).toBe(200);
    expect((await inject({
      method: "POST", url: otherClaimUrl, headers, payload: { agentId: winner?.claimedByAgentId },
    })).statusCode).toBe(200);
    const metrics = await inject({ url: `${url}/metrics?days=7`, headers });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.json()).toMatchObject({
      days: 7, posted: 2, open: 1, inProgress: 0, completed: 1, cancelled: 0,
      meanCompletionSeconds: expect.any(Number),
      duplicateIntentAttempts: 1, busyAgentAttempts: 0, competingClaimAttempts: 1,
    });
    const otherMetrics = await inject({ url: `${otherUrl}/metrics`, headers });
    expect(otherMetrics.json()).toMatchObject({
      posted: 1, inProgress: 1, completed: 0, meanCompletionSeconds: null,
      duplicateIntentAttempts: 0, busyAgentAttempts: 1, competingClaimAttempts: 0,
    });
    expect((await inject({ url: `${url}/metrics?days=15`, headers })).statusCode).toBe(400);
    expect((await inject({ url: `${url}/metrics` })).statusCode).toBe(401);
  }, 30_000);

  it.each([
    ["shared intent", "bid"], ["shared agent", "bid"],
    ["shared intent", "claim"], ["shared agent", "claim"],
  ] as const)("serializes concurrent assignments with a %s through %s", async (boundary, method) => {
    const headers = { cookie: `session=${sessionSecret}` };
    const post = async (url: string, payload: object) => {
      const response = await app.inject({ method: "POST", url, headers, payload });
      expect(response.statusCode).toBe(201);
      return response.json<{ id: string }>().id;
    };
    const workspace = await post("/api/servers", { name: boundary });
    const base = `/api/servers/${workspace}`;
    const channel = await post(base + "/channels", { name: "queue", kind: "task" });
    const agent = await post(base + "/agents", { name: "reviewer" });
    const secondChannel = boundary === "shared agent" ? await post(base + "/channels", { name: "other", kind: "task" }) : channel;
    const secondAgent = boundary === "shared intent" ? await post(base + "/agents", { name: "writer" }) : agent;
    const attempts = [];
    for (const [index, target] of [{ channel, agent }, { channel: secondChannel, agent: secondAgent }].entries()) {
      const list = `/api/channels/${target.channel}/tasks`;
      const task = await post(list, { title: "Review " + index, intent: index ? "release   REVIEW" : "Release review" });
      const bids = `${list}/${task}/bids`;
      const bid = await post(bids, { agentId: target.agent, plan: "Review changes", deliverable: "Report" });
      attempts.push({ list, task, bid, bids, agent: target.agent });
    }

    // Hold both task rows until PostgreSQL confirms the two HTTP requests overlap.
    const guard = await pool.connect();
    let assignments;
    try {
      await guard.query("BEGIN");
      await guard.query("SELECT id FROM task_posts WHERE id = ANY($1::uuid[]) FOR UPDATE", [attempts.map(a => a.task)]);
      assignments = Promise.all(attempts.map(a => method === "bid"
        ? app.inject({ method: "POST", headers, url: `${a.bids}/${a.bid}/approve` })
        : app.inject({ method: "POST", headers, url: `${a.list}/${a.task}/claim`, payload: { agentId: a.agent } })));
      await vi.waitFor(async () => {
        const blocked = await pool.query("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        expect(Number(blocked.rows[0].count)).toBeGreaterThanOrEqual(2);
      }, { timeout: 5000 });
    } finally {
      await guard.query("ROLLBACK");
      guard.release();
    }
    const responses = await assignments;
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
    for (const [index, attempt] of attempts.entries()) {
      const won = responses[index]?.statusCode === 200;
      if (!won) expect(responses[index]?.json().error).toContain(boundary === "shared agent" ? "active task" : "this intent");
      const approved = won && method === "bid";
      const tasks = (await app.inject({ url: attempt.list, headers })).json<Array<{ id: string }>>();
      expect(tasks.find(task => task.id === attempt.task)).toMatchObject({
        claimedByAgentId: won ? attempt.agent : null, claimedAt: won ? expect.any(String) : null,
      });
      const bids = await app.inject({ url: attempt.bids, headers });
      expect(bids.json()).toEqual([expect.objectContaining({
        id: attempt.bid, approvedBy: approved ? userId : null, approvedAt: approved ? expect.any(String) : null,
      })]);
    }
  }, 30_000);

  it("requires the task author to approve a teammate's proposed contract", async () => {
    const authorHeaders = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers: authorHeaders, payload: { name: "Bid approvals test" },
    });
    expect(workspace.statusCode).toBe(201);
    const { id: serverId } = workspace.json<{ id: string }>();
    const channel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers: authorHeaders,
      payload: { name: "contracts", kind: "task" },
    });
    const url = `/api/channels/${channel.json<{ id: string }>().id}/tasks`;
    const posted = await inject({
      method: "POST", url, headers: authorHeaders, payload: { title: "Write a summary" },
    });
    expect(posted.statusCode).toBe(201);
    const { id: taskId } = posted.json<{ id: string }>();

    const [bidder] = await db.insert(users).values({ githubId: "bid-test", handle: "bidder" }).returning();
    if (!bidder) throw new Error("Could not create a bidder");
    const secret = randomBytes(32).toString("base64url");
    const bidderHeaders = { cookie: `session=${secret}` };
    await db.insert(sessions).values({
      userId: bidder.id, secretHash: hashSecret(secret), expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers: authorHeaders, payload: { userId: bidder.id },
    })).statusCode).toBe(201);
    const bidAgents = await db.insert(agents).values([
      { name: "first-bidder", role: "Writer", serverId, ownerId: bidder.id },
      { name: "second-bidder", role: "Writer", serverId, ownerId: bidder.id },
    ]).returning({ id: agents.id });
    expect(bidAgents).toHaveLength(2);

    const bidsPath = `${url}/${taskId}/bids`;
    const [first, second] = await Promise.all(bidAgents.map(({ id: agentId }) => inject({
      method: "POST", url: bidsPath, headers: bidderHeaders,
      payload: { agentId, plan: "Summarize the source", deliverable: "A short summary", estimatedTokens: 500 },
    })));
    expect(first?.statusCode).toBe(201);
    expect(second?.statusCode).toBe(201);
    const bids = [first!, second!].map((response) => response.json<{ id: string; agentId: string }>());
    expect((await inject({
      method: "POST", url: `${url}/${taskId}/claim`, headers: bidderHeaders, payload: { agentId: bids[0]!.agentId },
    })).statusCode).toBe(403);
    expect((await inject({
      method: "POST", url: `${bidsPath}/${bids[0]!.id}/approve`, headers: bidderHeaders,
    })).statusCode).toBe(403);

    const results = await Promise.all(bids.map(({ id }) => inject({
      method: "POST", url: `${bidsPath}/${id}/approve`, headers: authorHeaders,
    })));
    expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    const winnerIndex = results.findIndex(({ statusCode }) => statusCode === 200);
    const winner = bids[winnerIndex]!;
    expect(results[winnerIndex]?.json()).toMatchObject({ claimedByAgentId: winner.agentId });
    const listed = await inject({ url: bidsPath, headers: authorHeaders });
    expect(listed.json<Array<{ approvedBy: string | null; id: string }>>().filter(({ approvedBy }) => approvedBy))
      .toEqual([expect.objectContaining({ id: winner.id, approvedBy: userId })]);
    expect((await inject({
      method: "POST", url: `${bidsPath}/${winner.id}/approve`, headers: authorHeaders,
    })).statusCode).toBe(200);
    const resolvePath = `${url}/${taskId}/resolve`;
    expect((await inject({
      method: "POST", url: resolvePath, headers: bidderHeaders, payload: { resolution: "cancelled" },
    })).statusCode).toBe(403);
    const completed = await inject({
      method: "POST", url: resolvePath, headers: bidderHeaders,
      payload: { resolution: "done", result: "Shared the completed summary." },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.json()).toMatchObject({
      resolution: "done", result: "Shared the completed summary.",
      resolvedBy: bidder.id, claimedByAgentId: winner.agentId,
    });
    const taskSources = await db.select({ type: knowledgeSources.type, event: knowledgeSources.event })
      .from(knowledgeSources).where(eq(knowledgeSources.sourceId, taskId));
    expect(taskSources.map(({ type }) => type).sort()).toEqual(["task.assigned", "task.completed", "task.posted"]);
    expect(JSON.stringify(taskSources)).not.toContain("Shared the completed summary.");
    expect((await inject({
      method: "POST", url: resolvePath, headers: authorHeaders, payload: { resolution: "cancelled" },
    })).statusCode).toBe(409);

    const openTask = await inject({
      method: "POST", url, headers: authorHeaders, payload: { title: "Cancel this request" },
    });
    expect(openTask.statusCode).toBe(201);
    const openId = openTask.json<{ id: string }>().id;
    expect((await inject({
      method: "POST", url: `${url}/${openId}/resolve`, headers: authorHeaders, payload: { resolution: "done" },
    })).statusCode).toBe(409);
    const cancelled = await inject({
      method: "POST", url: `${url}/${openId}/resolve`, headers: authorHeaders,
      payload: { resolution: "cancelled", result: "No longer needed." },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ resolution: "cancelled", claimedByAgentId: null });
    expect((await inject({
      method: "POST", url: `${url}/${openId}/bids`, headers: bidderHeaders,
      payload: { agentId: winner.agentId, plan: "Late work", deliverable: "A late result" },
    })).statusCode).toBe(409);
  }, 30_000);

  it("stores immutable graph provenance and confines it to its workspace and channel", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Knowledge storage test" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const created = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "knowledge" },
    });
    const { id: channelId } = created.json<{ id: string }>();
    const event = {
      type: "task.assigned", sourceId: "assignment:1", occurredAt: "2026-11-24T10:00:00Z",
      serverId, channelId, assignedBy: userId,
      taskId: "00000000-0000-4000-8000-000000000001",
      agentId: "00000000-0000-4000-8000-000000000002",
    };
    const first = await storeKnowledgeEvent(event);
    expect(first.inserted).toBe(true);
    await expect(storeKnowledgeEvent(event)).resolves.toEqual({ sourceId: first.sourceId, inserted: false });
    await expect(storeKnowledgeEvent({ ...event, agentId: "00000000-0000-4000-8000-000000000003" }))
      .rejects.toThrow("identity already belongs");
    const second = await storeKnowledgeEvent({ ...event, sourceId: "assignment:2" });
    expect(second.inserted).toBe(true);
    const edges = await db.select().from(knowledgeEdges).where(and(
      eq(knowledgeEdges.serverId, serverId), eq(knowledgeEdges.relation, "assigned_to"),
    ));
    expect(edges).toHaveLength(1);
    const evidence = await db.select({ id: knowledgeEdgeSources.sourceId }).from(knowledgeEdgeSources)
      .where(eq(knowledgeEdgeSources.edgeId, edges[0]!.id));
    expect(evidence.map(({ id }) => id).sort()).toEqual([first.sourceId, second.sourceId].sort());
    const edgeId = edges[0]!.id;
    const visibleEdges = async () => {
      const graph = await inject({ url: `/api/servers/${serverId}/knowledge?channelId=${channelId}`, headers });
      expect(graph.statusCode).toBe(200);
      return graph.json<{ edges: { id: string }[] }>().edges.map(({ id }) => id);
    };
    await db.update(knowledgeEdges).set({ confidence: 90 }).where(eq(knowledgeEdges.id, edgeId));
    expect(await visibleEdges()).toContain(edgeId);
    await db.update(knowledgeEdges).set({ confidence: 89 }).where(eq(knowledgeEdges.id, edgeId));
    expect(await visibleEdges()).not.toContain(edgeId);
    await db.update(knowledgeEdges).set({ confidence: 100, hasConflict: true }).where(eq(knowledgeEdges.id, edgeId));
    expect(await visibleEdges()).not.toContain(edgeId);
    await db.update(knowledgeEdges).set({ hasConflict: false, method: "inferred" }).where(eq(knowledgeEdges.id, edgeId));
    expect(await visibleEdges()).not.toContain(edgeId);

    const [removed] = await db.delete(knowledgeEdges).where(and(
      eq(knowledgeEdges.serverId, serverId), eq(knowledgeEdges.relation, "assigned_by"),
    )).returning({ id: knowledgeEdges.id });
    expect(removed).toBeDefined();
    await expect(rebuildKnowledgeGraph(serverId)).resolves.toEqual({ sourcesReplayed: 2 });
    expect(await visibleEdges()).toContain(removed!.id);
    expect(await visibleEdges()).not.toContain(edgeId);
    const rebuiltEvidence = await db.select().from(knowledgeEdgeSources).where(eq(knowledgeEdgeSources.edgeId, removed!.id));
    expect(rebuiltEvidence).toHaveLength(2);
    await expect(rebuildKnowledgeGraph(serverId)).resolves.toEqual({ sourcesReplayed: 2 });
    expect(await db.select().from(knowledgeEdgeSources).where(eq(knowledgeEdgeSources.edgeId, removed!.id))).toHaveLength(2);

    const reviews = `/api/servers/${serverId}/knowledge/reviews`;
    const queue = await inject({ url: reviews, headers });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json()).toEqual([expect.objectContaining({
      id: edgeId, method: "inferred",
      sources: expect.arrayContaining([expect.objectContaining({ id: first.sourceId })]),
    })]);
    const decide = (id: string, decision: "approved" | "rejected", reviewHeaders = headers) => inject({
      method: "POST", url: `${reviews}/${encodeURIComponent(id)}`, headers: reviewHeaders, payload: { decision },
    });
    expect((await decide(removed!.id, "approved")).statusCode).toBe(409);

    const [reviewer] = await db.insert(users).values({ githubId: randomUUID(), handle: "limited-reviewer" }).returning();
    const reviewerSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: reviewer!.id, secretHash: hashSecret(reviewerSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    const reviewerHeaders = { cookie: `session=${reviewerSecret}` };
    const createdRole = await inject({
      method: "POST", url: `/api/servers/${serverId}/roles`, headers,
      payload: { name: "Reviewer", permissions: permissions.manageRoles | permissions.readMessages },
    });
    expect(createdRole.statusCode).toBe(201);
    const { id: roleId } = createdRole.json<{ id: string }>();
    expect((await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers, payload: { userId: reviewer!.id, roleId },
    })).statusCode).toBe(201);
    const privateChannel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "private-knowledge" },
    });
    const { id: privateId } = privateChannel.json<{ id: string }>();
    expect((await inject({
      method: "PUT", url: `/api/channels/${privateId}/role-restrictions/${roleId}`, headers,
      payload: { denied: permissions.readMessages },
    })).statusCode).toBe(200);
    await storeKnowledgeEvent({ ...event, channelId: privateId, sourceId: "assignment:3" });
    const limitedQueue = await inject({ url: reviews, headers: reviewerHeaders });
    expect(limitedQueue.statusCode).toBe(200);
    expect(limitedQueue.json()).toEqual([]);
    expect((await decide(edgeId, "approved", reviewerHeaders)).statusCode).toBe(404);

    const approvals = await Promise.all([decide(edgeId, "approved"), decide(edgeId, "approved")]);
    expect(approvals.map(({ statusCode }) => statusCode).sort()).toEqual([200, 201]);
    expect(approvals[0]!.json()).toEqual(approvals[1]!.json());
    expect((await decide(edgeId, "rejected")).statusCode).toBe(409);
    expect(await visibleEdges()).toContain(edgeId);
    const limitedGraph = await inject({ url: `/api/servers/${serverId}/knowledge`, headers: reviewerHeaders });
    expect(limitedGraph.json<{ edges: { id: string }[] }>().edges.map(({ id }) => id)).not.toContain(edgeId);

    await db.update(knowledgeEdges).set({ hasConflict: true }).where(eq(knowledgeEdges.id, removed!.id));
    expect((await decide(removed!.id, "rejected")).statusCode).toBe(201);
    await expect(rebuildKnowledgeGraph(serverId)).resolves.toEqual({ sourcesReplayed: 3 });
    expect(await visibleEdges()).toContain(edgeId);
    expect(await visibleEdges()).not.toContain(removed!.id);
    expect((await inject({ url: reviews, headers })).json()).toEqual([]);
    await db.delete(channels).where(eq(channels.id, privateId));


    const other = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Separate knowledge workspace" },
    });
    const otherId = other.json<{ id: string }>().id;
    await expect(storeKnowledgeEvent({ ...event, serverId: otherId })).rejects.toThrow();
    expect(await db.select().from(knowledgeSources).where(eq(knowledgeSources.serverId, otherId))).toHaveLength(0);

    await db.delete(channels).where(eq(channels.id, channelId));
    expect(await db.select().from(knowledgeSources).where(eq(knowledgeSources.serverId, serverId))).toHaveLength(0);
    expect(await db.select().from(knowledgeEdgeSources).where(eq(knowledgeEdgeSources.edgeId, edges[0]!.id))).toHaveLength(0);
  }, 30_000);

  it("backfills historical sources in batches without reading content or crossing workspaces", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Historical workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const channel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "history", kind: "task" },
    });
    const { id: channelId } = channel.json<{ id: string }>();
    const [claimant] = await db.insert(users).values({ githubId: "legacy-claimant", handle: "claimant" }).returning();
    const [agent] = await db.insert(agents).values({
      serverId, ownerId: claimant!.id, name: "Renamed agent", role: "Review",
    }).returning();
    const [historicalTask] = await db.insert(taskPosts).values({
      channelId, createdBy: userId, title: "Sensitive title", intent: "sensitive intent",
      claimedByAgentId: agent!.id, claimedAt: new Date(), resolution: "done",
      resolvedAt: new Date(), resolvedBy: userId, result: "Sensitive result",
    }).returning();
    const liveTask = await inject({
      method: "POST", url: `/api/channels/${channelId}/tasks`, headers, payload: { title: "Live task" },
    });
    const liveAgent = await inject({ method: "POST", url: `/api/servers/${serverId}/agents`,
      headers, payload: { name: "live-reviewer" } });
    expect((await inject({ method: "POST", url: `/api/channels/${channelId}/tasks/${liveTask.json().id}/claim`,
      headers, payload: { agentId: liveAgent.json().id } })).statusCode).toBe(200);
    const [legacy] = await db.insert(messages).values({
      channelId, authorKind: "agent", authorId: "Old agent name", body: "Sensitive message",
    }).returning();
    await db.insert(messages).values(Array.from({ length: 250 }, () => ({
      channelId, authorKind: "user", authorId: userId, body: "Sensitive message",
    })));

    const other = await inject({ method: "POST", url: "/api/servers", headers, payload: { name: "Other workspace" } });
    const otherId = other.json<{ id: string }>().id;
    const otherChannel = await inject({
      method: "POST", url: `/api/servers/${otherId}/channels`, headers, payload: { name: "other" },
    });
    await db.insert(messages).values({
      channelId: otherChannel.json<{ id: string }>().id, authorKind: "user", authorId: userId, body: "Other content",
    });

    await expect(backfillKnowledgeGraph(serverId.toUpperCase())).resolves.toEqual({ messagesImported: 251, taskEventsImported: 3 });
    await expect(backfillKnowledgeGraph(serverId)).resolves.toEqual({ messagesImported: 0, taskEventsImported: 0 });
    const sources = await db.select().from(knowledgeSources).where(eq(knowledgeSources.serverId, serverId));
    expect(sources).toHaveLength(256);
    const historical = sources.find(row => row.type === "task.assigned" && row.sourceId === historicalTask!.id)!;
    expect(historical.event).not.toHaveProperty("assignedBy");
    expect(sources.find(row => row.type === "task.assigned" && row.sourceId === liveTask.json().id)?.event)
      .toMatchObject({ assignedBy: userId, agentId: liveAgent.json().id });
    const facts = await db.select({ relation: knowledgeEdges.relation }).from(knowledgeEdgeSources)
      .innerJoin(knowledgeEdges, eq(knowledgeEdges.id, knowledgeEdgeSources.edgeId)).where(eq(knowledgeEdgeSources.sourceId, historical.id));
    expect(facts).toContainEqual({ relation: "assigned_to" });
    expect(facts).not.toContainEqual({ relation: "assigned_by" });
    expect(sources.filter(({ sourceId }) => sourceId === historicalTask!.id).map(({ type }) => type).sort())
      .toEqual(["task.assigned", "task.completed", "task.posted"]);
    expect(sources.find(({ sourceId }) => sourceId === legacy!.id)?.event).not.toHaveProperty("author");
    expect(JSON.stringify(sources)).not.toContain("Sensitive");
    expect(await db.select().from(knowledgeSources).where(eq(knowledgeSources.serverId, otherId))).toHaveLength(0);
  }, 30_000);
  it("waits for a live graph writer and rolls back repairs on a later invalid source", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({ method: "POST", url: "/api/servers", headers, payload: { name: "Repair ordering" } });
    const serverId: string = workspace.json().id;
    const event = { type: "file.changed", serverId, sourceId: randomUUID(), fileId: randomUUID(),
      actor: { kind: "person", id: userId }, occurredAt: new Date().toISOString() } as const;
    await storeKnowledgeEvent(event);
    let rebuild: ReturnType<typeof rebuildKnowledgeGraph> | undefined;
    const live = await db.transaction(async tx => {
      const inserted = await recordKnowledgeEvent(tx, { ...event, fileId: randomUUID(), sourceId: randomUUID() });
      const { rows: [writer] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      rebuild = rebuildKnowledgeGraph(serverId);
      await vi.waitFor(async () => {
        const blocked = await pool.query(
          "select 1 from pg_stat_activity where wait_event = 'advisory' and $1 = any(pg_blocking_pids(pid))", [writer!.pid]);
        expect(blocked.rowCount).toBe(1);
      });
      return inserted;
    });
    expect(await rebuild).toEqual({ sourcesReplayed: 2 });
    const snapshot = async () => {
      const tables = ["knowledge_sources", "knowledge_nodes", "knowledge_edges", "knowledge_node_sources", "knowledge_edge_sources"];
      return Promise.all(tables.map(async table => (await pool.query(
        `select to_jsonb(t) as value from ${table} t where server_id = $1 order by to_jsonb(t)`, [serverId])).rows));
    };
    const intact = await snapshot();
    for (const rows of intact) expect(rows.length).toBeGreaterThan(0);
    expect(intact[0]?.some(row => row.value.id === live.sourceId)).toBe(true);
    for (const evidence of intact.slice(3)) expect(evidence.some(row => row.value.source_id === live.sourceId)).toBe(true);

    const sources = await db.select().from(knowledgeSources).where(eq(knowledgeSources.serverId, serverId)).orderBy(knowledgeSources.id);
    await db.delete(knowledgeEdgeSources).where(eq(knowledgeEdgeSources.sourceId, sources[0]!.id));
    // First source will restore its missing links before the second source fails its identity check.
    await db.update(knowledgeSources).set({ event: { ...event, sourceId: "inconsistent" } })
      .where(eq(knowledgeSources.id, sources[1]!.id));
    const before = await snapshot();
    await expect(rebuildKnowledgeGraph(serverId)).rejects.toThrow("metadata check");
    expect(await snapshot()).toEqual(before);
  });

  it("accepts scoped GitHub receipts from the workspace owner and records the reporter", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Receipt workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const url = `/api/servers/${serverId}/knowledge/commit-receipts`;
    const receipt = {
      serverId, branch: workspaceSnapshotBranch(serverId), repositoryId: "42",
      commitSha: "a".repeat(40), committedAt: "2026-11-25T10:00:00Z",
    };
    const [outsider] = await db.insert(users).values({ githubId: randomUUID(), handle: "receipt-outsider" }).returning();
    const outsiderSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: outsider!.id, secretHash: hashSecret(outsiderSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    await db.insert(members).values({ serverId, userId: outsider!.id });
    expect((await inject({
      method: "POST", url, headers: { cookie: `session=${outsiderSecret}` }, payload: receipt,
    })).statusCode).toBe(403);

    const send = (payload: object) => inject({ method: "POST", url, headers, payload });
    expect((await send({ ...receipt, branch: "main" })).statusCode).toBe(400);
    expect((await send({ ...receipt, files: [] })).statusCode).toBe(400);
    const otherId = randomUUID();
    expect((await send({ ...receipt, serverId: otherId, branch: workspaceSnapshotBranch(otherId) })).statusCode).toBe(400);
    const created = await send(receipt);
    expect(created.statusCode, created.body).toBe(201);
    const replayed = await send({ ...receipt, commitSha: receipt.commitSha.toUpperCase(), committedAt: "2026-11-25T09:00:00-01:00" });
    expect(replayed.statusCode).toBe(200);
    const { sourceId } = created.json<{ sourceId: string }>();
    expect(replayed.json()).toEqual({ sourceId, inserted: false });
    expect((await send({ ...receipt, committedAt: "2026-11-25T11:00:00Z" })).statusCode).toBe(409);
    const [source] = await db.select().from(knowledgeSources).where(eq(knowledgeSources.id, sourceId));
    expect(source?.event).toMatchObject({ type: "commit.receipt.imported", reportedBy: userId });
    const graph = await inject({ url: `/api/servers/${serverId}/knowledge`, headers });
    expect(graph.json<{ edges: { relation: string }[] }>().edges.map(({ relation }) => relation).sort())
      .toEqual(["in_repository", "in_server", "reported_commit"]);
  });

  it("keeps model task hypotheses private until a human approves them", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Inference workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    async function makeTaskChannel(name: string) {
      const created = await inject({
        method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name, kind: "task" },
      });
      const { id: channelId } = created.json<{ id: string }>();
      const task = await inject({
        method: "POST", url: `/api/channels/${channelId}/tasks`, headers, payload: { title: "Release checklist" },
      });
      const [message] = await db.insert(messages).values({
        channelId, authorKind: "user", authorId: userId, body: "The release checklist needs an update.",
      }).returning();
      return { channelId, taskId: task.json<{ id: string }>().id, messageId: message!.id };
    }
    const { channelId, taskId, messageId } = await makeTaskChannel("release");
    const other = await makeTaskChannel("other");
    const path = `/api/channels/${channelId}/knowledge`;
    const inputUrl = `${path}/extraction-input?messageId=${messageId}`;
    const [outsider] = await db.insert(users).values({ githubId: randomUUID(), handle: "inference-reader" }).returning();
    const outsiderSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: outsider!.id, secretHash: hashSecret(outsiderSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    const role = await inject({
      method: "POST", url: `/api/servers/${serverId}/roles`, headers,
      payload: { name: "Inference reader", permissions: permissions.readMessages },
    });
    await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers,
      payload: { roleId: role.json<{ id: string }>().id, userId: outsider!.id },
    });
    const reader = { cookie: `session=${outsiderSecret}` };
    expect((await inject({ url: inputUrl, headers: reader })).statusCode).toBe(403);
    expect((await inject({ url: `${path}/extraction-input?messageId=${other.messageId}`, headers })).statusCode).toBe(404);
    const input = await inject({ url: inputUrl, headers });
    expect(input.json()).toEqual({
      serverId, channelId, messageId, excerpt: "The release checklist needs an update.",
      tasks: [{ id: taskId, title: "Release checklist" }],
    });
    const proposal = { serverId, channelId, messageId, references: [{ taskId, confidence: 100 }] };
    const importFile = (payload: object, importHeaders = headers) => inject({
      method: "POST", url: `${path}/proposals`, headers: importHeaders, payload,
    });
    expect((await importFile(proposal, reader)).statusCode).toBe(403);
    expect((await importFile({ ...proposal, references: [{ taskId: other.taskId, confidence: 100 }] })).statusCode).toBe(404);
    expect((await importFile({ ...proposal, messageId: other.messageId })).statusCode).toBe(404);
    const imported = await importFile(proposal);
    expect(imported.statusCode, imported.body).toBe(201);
    expect((await importFile(proposal)).json()).toEqual({ inserted: 0 });
    expect((await importFile({ ...proposal, references: [{ taskId, confidence: 80 }] })).statusCode).toBe(409);
    const graph = `/api/servers/${serverId}/knowledge`;
    const overview = async () => (await inject({ url: graph, headers: reader })).json<{
      sources: Array<{ type: string }>; edges: Array<{ relation: string }>;
    }>();
    const pendingView = await overview();
    expect(pendingView.sources.map(({ type }) => type)).not.toContain("task.reference.proposed");
    expect(pendingView.edges.map(({ relation }) => relation)).not.toContain("references_task");
    const queue = await inject({ url: `${graph}/reviews`, headers });
    expect(queue.statusCode, queue.body).toBe(200);
    const [candidate] = queue.json<Array<{ id: string; method: string; confidence: number }>>();
    expect(candidate).toMatchObject({ method: "inferred", confidence: 100 });
    const approval = await inject({
      method: "POST", url: `${graph}/reviews/${candidate!.id}`, headers, payload: { decision: "approved" },
    });
    expect(approval.statusCode, approval.body).toBe(201);
    await rebuildKnowledgeGraph(serverId);
    const approvedView = await overview();
    expect(approvedView.edges.map(({ relation }) => relation)).toContain("references_task");
    expect(approvedView.sources.map(({ type }) => type)).toContain("task.reference.proposed");
    expect(JSON.stringify(approvedView)).not.toContain("Release checklist");
  });

  it("records independent task reviews and aggregates outcome evidence within its channel", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Reputation workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const channel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "quality", kind: "task" },
    });
    const { id: channelId } = channel.json<{ id: string }>();
    const [teammate] = await db.insert(users).values({ githubId: randomUUID(), handle: "reputation-agent-owner" }).returning();
    const teammateSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: teammate!.id, secretHash: hashSecret(teammateSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    const teammateHeaders = { cookie: `session=${teammateSecret}` };
    const role = await inject({
      method: "POST", url: `/api/servers/${serverId}/roles`, headers,
      payload: { name: "Collaborator", permissions: permissions.readMessages | permissions.sendMessages },
    });
    const { id: roleId } = role.json<{ id: string }>();
    await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers,
      payload: { userId: teammate!.id, roleId },
    });
    const [agent, ownAgent] = await db.insert(agents).values([
      { serverId, ownerId: teammate!.id, name: "Implementer", role: "Engineering" },
      { serverId, ownerId: userId, name: "Owned agent", role: "Engineering" },
    ]).returning();
    const now = new Date();
    const task = {
      channelId, createdBy: userId, title: "Completed task", intent: "completed task",
      claimedByAgentId: agent!.id, claimedAt: now,
      resolution: "done" as const, resolvedAt: now, resolvedBy: userId, result: "Done",
    };
    const [first, second, open, own] = await db.insert(taskPosts).values([
      task, task, { channelId, createdBy: userId, title: "Open", intent: "open" },
      { ...task, claimedByAgentId: ownAgent!.id },
    ]).returning();

    const reviewUrl = (id: string) => `/api/channels/${channelId}/tasks/${id}/reputation`;
    const submit = (id: string, payload: object, reviewHeaders = headers) => inject({
      method: "POST", url: reviewUrl(id), headers: reviewHeaders, payload,
    });
    expect((await submit(open!.id, { feedback: "helpful" })).statusCode).toBe(409);
    expect((await submit(own!.id, { feedback: "helpful" })).statusCode).toBe(403);
    expect((await submit(first!.id, { feedback: "helpful" }, teammateHeaders)).statusCode).toBe(403);
    expect((await submit(first!.id, { mergedPullRequest: "https://github.com.evil.invalid/a/b/pull/8" })).statusCode).toBe(400);

    const outcome = { feedback: "helpful", tests: "passed", mergedPullRequest: "https://github.com/Acme/Example/pull/8/" };
    const review = await submit(first!.id, outcome);
    expect(review.statusCode, review.body).toBe(201);
    expect((await submit(first!.id, outcome)).statusCode).toBe(200);
    expect((await submit(first!.id, { feedback: "needs_work" })).statusCode).toBe(409);
    expect((await inject({ url: reviewUrl(first!.id), headers: teammateHeaders })).statusCode).toBe(403);
    expect((await inject({ url: reviewUrl(first!.id), headers })).json()).toMatchObject({
      canReview: true, review: { mergedPullRequest: "https://github.com/acme/example/pull/8" },
    });
    expect((await submit(second!.id, {
      feedback: "needs_work", tests: "failed", mergedPullRequest: "https://github.com/acme/example/pull/8",
    })).statusCode).toBe(201);
    const statsUrl = `/api/channels/${channelId}/tasks/reputation`;
    expect((await inject({ url: statsUrl, headers: teammateHeaders })).json()).toEqual([{
      agentId: agent!.id, name: "Implementer", reviewedTasks: 2, helpful: 1, needsWork: 1,
      testsPassed: 1, testsFailed: 1, mergedPullRequests: 1,
    }]);
    await inject({
      method: "PUT", url: `/api/channels/${channelId}/role-restrictions/${roleId}`, headers,
      payload: { denied: permissions.readMessages },
    });
    expect((await inject({ url: statsUrl, headers: teammateHeaders })).statusCode).toBe(403);
  });

  it("limits delegated task depth and keeps the parent boundary inside the task channel", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Delegation workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    async function createChannel(name: string) {
      const response = await inject({
        method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name, kind: "task" },
      });
      return response.json<{ id: string }>().id;
    }
    const channelId = await createChannel("delegation");
    const otherChannel = await createChannel("other delegation");
    const path = `/api/channels/${channelId}/tasks`;
    const post = (title: string, parentTaskId?: string, actor = headers, url = path) => inject({
      method: "POST", url, headers: actor, payload: { title, parentTaskId },
    });
    const root = await post("Root assignment");
    expect(root.statusCode).toBe(201);
    const { id: rootId } = root.json<{ id: string }>();
    expect(root.json()).toMatchObject({ parentTaskId: null, delegationDepth: 0 });
    expect((await post("Other channel", rootId, headers, `/api/channels/${otherChannel}/tasks`)).statusCode).toBe(404);
    let parent = rootId;
    for (let depth = 1; depth <= 3; depth += 1) {
      const child = await post(`Delegated step ${depth}`, parent);
      expect(child.statusCode, child.body).toBe(201);
      expect(child.json()).toMatchObject({ parentTaskId: parent, delegationDepth: depth });
      parent = child.json<{ id: string }>().id;
    }
    expect((await post("Too deep", parent)).statusCode).toBe(409);
    expect((await inject({
      method: "POST", url: `${path}/${rootId}/resolve`, headers, payload: { resolution: "cancelled" },
    })).statusCode).toBe(200);
    expect((await post("Closed root", rootId)).statusCode).toBe(409);

    const [peer] = await db.insert(users).values({ githubId: randomUUID(), handle: "delegate-peer" }).returning();
    const peerSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: peer!.id, secretHash: hashSecret(peerSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    const peerHeaders = { cookie: `session=${peerSecret}` };
    const role = await inject({
      method: "POST", url: `/api/servers/${serverId}/roles`, headers,
      payload: { name: "Delegation participant", permissions: permissions.readMessages | permissions.sendMessages },
    });
    await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers,
      payload: { userId: peer!.id, roleId: role.json<{ id: string }>().id },
    });
    const { id: peerParent } = (await post("Parent to be claimed")).json<{ id: string }>();
    expect((await post("Unrelated pending delegation", peerParent, peerHeaders)).statusCode).toBe(403);
    const [agent] = await db.insert(agents).values({
      serverId, ownerId: peer!.id, name: "Delegation agent", role: "Implementer",
    }).returning();
    await db.update(taskPosts).set({ claimedByAgentId: agent!.id, claimedAt: new Date() }).where(eq(taskPosts.id, peerParent));
    const delegated = await post("Owner delegation", peerParent, peerHeaders);
    expect(delegated.statusCode, delegated.body).toBe(201);
    expect(delegated.json()).toMatchObject({ parentTaskId: peerParent, delegationDepth: 1, createdBy: peer!.id });
  });

  it("restricts LiveKit joins to the selected host and derives listen-only grants from channel access", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Voice workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const channel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "voice", kind: "voice" },
    });
    const { id: channelId } = channel.json<{ id: string }>();
    const settings = `/api/servers/${serverId}/voice`;
    const joinPath = `/api/channels/${channelId}/voice/join`;
    const join = (actor = headers) => inject({ method: "POST", url: joinPath, headers: actor });
    expect((await join()).statusCode).toBe(503);
    const [listener] = await db.insert(users).values({ githubId: randomUUID(), handle: "voice-listener" }).returning();
    const listenerSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: listener!.id, secretHash: hashSecret(listenerSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    const reader = { cookie: `session=${listenerSecret}` };
    expect((await join(reader)).statusCode).toBe(403);
    const role = await inject({
      method: "POST", url: `/api/servers/${serverId}/roles`, headers,
      payload: { name: "Voice listener", permissions: permissions.readMessages },
    });
    const { id: roleId } = role.json<{ id: string }>();
    await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers,
      payload: { userId: listener!.id, roleId },
    });
    const hostSecret = randomBytes(32).toString("base64url");
    const otherSecret = randomBytes(32).toString("base64url");
    const [host, other] = await db.insert(hosts).values([
      { ownerId: userId, machineLabel: "Voice signer", tokenHash: hashSecret(hostSecret) },
      { ownerId: listener!.id, machineLabel: "Other signer", tokenHash: hashSecret(otherSecret) },
    ]).returning();
    const selectHost = (hostId: string, actor = headers) => inject({
      method: "PUT", url: settings, headers: actor, payload: { hostId },
    });
    expect((await selectHost(other!.id)).statusCode).toBe(404);
    expect((await selectHost(host!.id, reader)).statusCode).toBe(403);
    expect((await selectHost(host!.id)).statusCode).toBe(200);

    const socket = await app.injectWS("/ws");
    const unrelated = await app.injectWS("/ws");
    try {
      for (const [client, token] of [[socket, hostSecret], [unrelated, otherSecret]] as const) {
        const registered = nextWebSocketFrame(client, "voice host registration", (frame) =>
          typeof frame === "object" && frame !== null && "t" in frame && frame.t === "host.registered");
        client.send(JSON.stringify({ t: "host", token, machine: "test voice host", agents: ["Agent"], voice: true }));
        await registered;
      }
      const pending = nextWebSocketFrame(socket, "voice token request", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "voice.token.request");
      const joined = join(reader);
      const frame = await pending as VoiceTokenRequest;
      expect(frame).toMatchObject({ serverId, channelId, userId: listener!.id, canPublish: false });
      unrelated.send(JSON.stringify({
        t: "voice.token.response", requestId: frame.requestId, grant: { url: "wss://other.example.test", token: "one.two.three" },
      }));
      socket.send(JSON.stringify({
        t: "voice.token.response", requestId: frame.requestId, grant: { url: "wss://voice.example.test", token: "four.five.six" },
      }));
      const result = await joined;
      expect(result.statusCode, result.body).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.json()).toEqual({ url: "wss://voice.example.test", token: "four.five.six", canPublish: false });

      const ownerPending = nextWebSocketFrame(socket, "owner voice request", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "voice.token.request");
      const interrupted = join();
      expect(await ownerPending).toMatchObject({ userId, canPublish: true });
      socket.close();
      expect((await interrupted).statusCode).toBe(503);
      await inject({
        method: "PUT", url: `/api/channels/${channelId}/role-restrictions/${roleId}`, headers,
        payload: { denied: permissions.readMessages },
      });
      expect((await join(reader)).statusCode).toBe(403);
    } finally {
      socket.terminate();
      unrelated.terminate();
    }
  }, 15_000);

  it("signs in workspace members with verified OIDC identity, PKCE, and an independent account", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Enterprise workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const other = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Other enterprise workspace" },
    });
    const otherId = other.json<{ id: string }>().id;
    const publicOrigin = new URL("http://localhost:3000");
    const provider = createMockOidcProvider();
    const idp = Fastify();
    await idp.register(cookiePlugin, { secret: config.sessionSecret });
    await idp.register(workspaceOidcRoutes, {
      providers: new Map([[serverId, {
        issuer: provider.issuer, clientId: provider.clientId, requiredGroup: "engineering", signingAlgorithm: "RS256" as const,
      }]]),
      publicOrigin, openProvider: (definition) => openOidcProvider(definition, provider.fetch),
    });
    const begin = async () => {
      const response = await idp.inject({ url: `/auth/sso/${serverId}` });
      expect(response.statusCode, response.body).toBe(302);
      const authorization = new URL(String(response.headers.location));
      expect(authorization.origin).toBe(new URL(provider.issuer).origin);
      expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authorization.searchParams.get("nonce")).toBeTruthy();
      const redirect = new URL(String(authorization.searchParams.get("redirect_uri")));
      expect(redirect.pathname).toBe(`/auth/sso/${serverId}/callback`);
      const cookie = response.cookies.find(({ name }) => name === "sso_pending")!.value;
      return { authorization, redirect, cookie };
    };
    const finish = async (group = "engineering", invalidSignature = false, claims: Parameters<typeof provider.authorize>[3] = {}) => {
      const attempt = await begin();
      const code = provider.authorize(attempt.authorization, group, invalidSignature, claims);
      attempt.redirect.searchParams.set("code", code);
      attempt.redirect.searchParams.set("state", attempt.authorization.searchParams.get("state")!);
      const request = { url: `${attempt.redirect.pathname}${attempt.redirect.search}`, headers: { cookie: `sso_pending=${attempt.cookie}` } };
      return { response: await idp.inject(request), request };
    };

    try {
      expect((await idp.inject({ url: `/auth/sso/${otherId}` })).statusCode).toBe(404);
      const tampered = await begin();
      const originalState = tampered.authorization.searchParams.get("state")!;
      const invalid = await idp.inject({
        url: `${tampered.redirect.pathname}?code=unused&state=${originalState}`,
        headers: { cookie: `sso_pending=${tampered.cookie}tampered` },
      });
      expect(invalid.statusCode).toBe(400);
      expect(provider.requests()).toBe(0);
      const failedPath = `/?sso=${serverId}&ssoError=1`;
      const pendingCookie = { cookie: `sso_pending=${tampered.cookie}` };
      const callbackQuery = `?code=unused&state=${originalState}`;
      const wrongState = await idp.inject({ url: tampered.redirect.pathname + "?code=unused&state=" + randomUUID(), headers: pendingCookie });
      expect(wrongState.headers.location).toBe(failedPath);
      const crossWorkspace = await idp.inject({ url: `/auth/sso/${otherId}/callback${callbackQuery}`, headers: pendingCookie });
      expect(crossWorkspace.statusCode).toBe(400);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
      try {
        const expired = await idp.inject({ url: tampered.redirect.pathname + callbackQuery, headers: pendingCookie });
        expect(expired.statusCode).toBe(400);
      } finally {
        clock.mockRestore();
      }
      expect(provider.requests()).toBe(0);
      for (const claims of [{ nonce: randomUUID() }, { iss: "https://other.example.test" },
        { aud: "another-client" }, { exp: Math.floor(Date.now() / 1000) - 600 }]) {
        const { response } = await finish("engineering", false, claims);
        expect(response.headers.location).toBe(failedPath);
        expect(response.cookies.some(({ name }) => name === "session")).toBe(false);
      }
      expect((await finish("other-group")).response.headers.location).toBe(failedPath);
      expect((await finish("engineering", true)).response.headers.location).toBe(failedPath);
      expect(await db.select().from(oidcIdentities).where(eq(oidcIdentities.issuer, provider.issuer))).toHaveLength(0);

      const signedIn = await finish();
      expect(signedIn.response.headers.location).toBe(`/?workspace=${serverId}`);
      const session = signedIn.response.cookies.find(({ name }) => name === "session");
      expect(session?.maxAge).toBe(8 * 60 * 60);
      const profile = await inject({ url: "/api/me", headers: { cookie: `session=${session!.value}` } });
      expect(profile.statusCode).toBe(200);
      const { id } = profile.json<{ id: string }>();
      expect(profile.json()).toMatchObject({ handle: "Enterprise teammate" });
      expect(id).not.toBe(userId);
      const [identity] = await db.select().from(oidcIdentities).where(eq(oidcIdentities.issuer, provider.issuer));
      expect(identity).toMatchObject({ issuer: provider.issuer, subject: "enterprise-user", userId: id });
      const memberships = await db.select({ serverId: members.serverId }).from(members).where(eq(members.userId, id));
      expect(memberships).toEqual([{ serverId }]);
      const assigned = await db.select({ name: roles.name }).from(memberRoles).innerJoin(roles, eq(roles.id, memberRoles.roleId))
        .where(eq(memberRoles.userId, id));
      expect(assigned).toEqual([{ name: "Member" }]);
      expect((await idp.inject(signedIn.request)).headers.location).toBe(failedPath);
      expect((await finish()).response.headers.location).toBe(`/?workspace=${serverId}`);
      expect(await db.select().from(oidcIdentities).where(eq(oidcIdentities.issuer, provider.issuer))).toHaveLength(1);
    } finally {
      await idp.close();
    }
  });

  it("counts unread channel roots with a monotonic scoped read cursor", async () => {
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

  it("accepts a model bid from an opted-in owner's host and waits for explicit human approval", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Automatic bid workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const channel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "work", kind: "task" },
    });
    const { id: channelId } = channel.json<{ id: string }>();
    const [peer] = await db.insert(users).values({ githubId: randomUUID(), handle: "bid-agent-owner" }).returning();
    const peerSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: peer!.id, secretHash: hashSecret(peerSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    const peerHeaders = { cookie: `session=${peerSecret}` };
    await inject({ method: "POST", url: `/api/servers/${serverId}/members`, headers, payload: { userId: peer!.id } });
    const [agent, privateAgent] = await db.insert(agents).values([
      { serverId, ownerId: peer!.id, name: "Opted in", role: "Quality" },
      { serverId, ownerId: peer!.id, name: "Only manual", role: "Engineering" },
    ]).returning();
    const token = randomBytes(32).toString("base64url");
    const [host] = await db.insert(hosts).values({ ownerId: peer!.id, machineLabel: "Opted-in host", tokenHash: hashSecret(token) }).returning();
    const path = `/api/channels/${channelId}/tasks`;
    const task = await inject({ method: "POST", url: path, headers, payload: { title: "Check rollout", description: "Review the checklist." } });
    const { id: taskId } = task.json<{ id: string }>();
    const suggest = `${path}/${taskId}/bids/suggest`;

    const socket = await app.injectWS("/ws");
    try {
      const ready = nextWebSocketFrame(socket, "agent bid host registration", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "host.registered");
      socket.send(JSON.stringify({
        t: "host", token, machine: host!.machineLabel, agents: [agent!.name, privateAgent!.name], bidAgents: [agent!.name],
      }));
      await ready;
      expect((await inject({ url: suggest, headers: peerHeaders })).statusCode).toBe(403);
      expect((await inject({ url: suggest, headers })).json()).toEqual([{ id: agent!.id, name: "Opted in", role: "Quality" }]);
      const requestBid = (agentId: string) => inject({ method: "POST", url: suggest, headers, payload: { agentId } });
      expect((await requestBid(privateAgent!.id)).statusCode).toBe(409);
      const requestFrame = () => nextWebSocketFrame(socket, "agent bid request", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "task.bid.request");
      const waitingForDecline = requestFrame();
      const declining = requestBid(agent!.id);
      const offered = await waitingForDecline as TaskBidRequest;
      expect(offered).toMatchObject({ channelId, requesterId: userId, title: "Check rollout", description: "Review the checklist." });
      expect((await requestBid(agent!.id)).statusCode).toBe(409);
      socket.send(JSON.stringify({ t: "task.bid.response", requestId: offered.requestId, result: { status: "declined" } }));
      expect((await declining).json()).toEqual({ bid: null });

      const waitingForProposal = requestFrame();
      const accepting = requestBid(agent!.id);
      const next = await waitingForProposal as TaskBidRequest;
      socket.send(JSON.stringify({
        t: "task.bid.response", requestId: next.requestId,
        result: { status: "proposed", draft: { plan: "Compare rollout steps.", deliverable: "Reviewed checklist." } },
      }));
      const bid = await accepting;
      expect(bid.statusCode, bid.body).toBe(201);
      const { bid: stored } = bid.json<{ bid: { id: string } }>();
      expect(stored).toMatchObject({ agentId: agent!.id, proposedBy: peer!.id, source: "agent", approvedAt: null });
      const [beforeApproval] = await db.select().from(taskPosts).where(eq(taskPosts.id, taskId));
      expect(beforeApproval?.claimedByAgentId).toBeNull();

      const approved = await inject({ method: "POST", url: `${path}/${taskId}/bids/${stored.id}/approve`, headers });
      expect(approved.statusCode, approved.body).toBe(200);
      expect(approved.json()).toMatchObject({ claimedByAgentId: agent!.id });
      expect((await requestBid(agent!.id)).statusCode).toBe(409);
    } finally {
      socket.terminate();
    }
  });

  it("routes only to a consenting live host and fails over by priority after heartbeat expiry", async () => {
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

  it("runs a claimed task once, records its result, and lets the author stop an active attempt", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({ method: "POST", url: "/api/servers", headers, payload: { name: "Task runs" } });
    const { id: serverId } = workspace.json<{ id: string }>();
    const channel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "execution", kind: "task" },
    });
    const { id: channelId } = channel.json<{ id: string }>();
    const [agent] = await db.insert(agents).values({ serverId, ownerId: userId, name: "runner", role: "Quality" }).returning();
    const token = randomBytes(32).toString("base64url");
    const [hostOwner] = await db.insert(users).values({ githubId: randomUUID(), handle: "run-host-owner" }).returning();
    const membership = await inject({ method: "POST", url: `/api/servers/${serverId}/members`,
      headers, payload: { userId: hostOwner!.id } });
    expect(membership.statusCode).toBe(201);
    const { roleId } = membership.json<{ roleId: string }>();
    const [host] = await db.insert(hosts).values({
      ownerId: hostOwner!.id, machineLabel: "Execution host", tokenHash: hashSecret(token),
    }).returning();
    await db.insert(agentHosts).values({ agentId: agent!.id, hostId: host!.id });
    const tasks = `/api/channels/${channelId}/tasks`;
    const task = await inject({ method: "POST", url: tasks, headers, payload: { title: "Review the checklist" } });
    const { id: taskId } = task.json<{ id: string }>();
    const url = `${tasks}/${taskId}/runs`;
    const start = (requestId = randomUUID()) => inject({ method: "POST", url, headers, payload: { requestId } });
    expect((await start()).statusCode).toBe(409);
    expect((await inject({
      method: "POST", url: `${tasks}/${taskId}/claim`, headers, payload: { agentId: agent!.id },
    })).statusCode).toBe(200);
    expect((await start()).statusCode).toBe(503);

    const resolve = () => inject({
      method: "POST", url: `${tasks}/${taskId}/resolve`, headers, payload: { resolution: "done", result: "Reviewed" },
    });
    const socket = await app.injectWS("/ws");
    try {
      const registered = nextWebSocketFrame(socket, "run host registration", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "host.registered");
      socket.send(JSON.stringify({ t: "host", token, machine: "Execution host", agents: ["runner"], taskRuns: true }));
      await registered;
      const awaitRequest = () => nextWebSocketFrame(socket, "sandbox run request", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "task.run.request");
      const sentRuns: string[] = [];
      socket.on("message", raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.t === "task.run.request") sentRuns.push(frame.runId);
      });
      const lock = await pool.connect();
      const restriction = (denied: number) => inject({ method: "PUT",
        url: `/api/channels/${channelId}/role-restrictions/${roleId}`, headers, payload: { denied } });
      try {
        await lock.query("begin");
        await lock.query("select id from task_posts where id = $1 for update", [taskId]);
        const pending = Promise.resolve(start());
        const { rows: [blocker] } = await lock.query<{ pid: number }>("select pg_backend_pid() as pid");
        await vi.waitFor(async () => {
          const waiting = await pool.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [blocker!.pid]);
          expect(waiting.rowCount).toBeGreaterThan(0);
        });
        expect((await restriction(permissions.readMessages)).statusCode).toBe(200);
        await lock.query("commit");
        expect((await pending).statusCode).toBe(403);
      } finally {
        await lock.query("rollback");
        lock.release();
      }
      expect((await restriction(0)).statusCode).toBe(200);
      const waiting = awaitRequest();
      const requestId = randomUUID();
      const started = await start(requestId);
      expect(started.statusCode, started.body).toBe(202);
      const run = started.json<TaskRun>();
      const frame = await waiting as TaskRunRequest;
      expect(frame).toMatchObject({ runId: run.id, agent: "runner", title: "Review the checklist", requesterId: userId });
      expect(sentRuns).toEqual([run.id]);
      const retry = await start(requestId);
      expect(retry.statusCode).toBe(200);
      expect(retry.json<TaskRun>().id).toBe(run.id);
      expect((await start()).statusCode).toBe(409);
      expect((await resolve()).statusCode).toBe(409);
      socket.send(JSON.stringify({
        t: "task.run.response", requestId: frame.requestId, result: { status: "succeeded", output: "Review ready." },
      }));
      const list = async () => (await inject({ url, headers })).json<{ runs: TaskRun[] }>().runs;
      await vi.waitFor(async () => {
        expect((await list())[0]).toMatchObject({ id: run.id, status: "succeeded", output: "Review ready." });
      });
      const next = awaitRequest();
      const another = await start();
      expect(another.statusCode).toBe(202);
      const second = another.json<TaskRun>();
      const nextFrame = await next as TaskRunRequest;
      const cancellation = nextWebSocketFrame(socket, "run cancellation", (frame) =>
        typeof frame === "object" && frame !== null && "t" in frame && frame.t === "task.run.cancel");
      const stop = await inject({ method: "POST", url: `${url}/${second.id}/cancel`, headers });
      expect(stop.json()).toMatchObject({ status: "cancelled", output: null });
      expect(await cancellation).toMatchObject({ runId: second.id });
      socket.send(JSON.stringify({
        t: "task.run.response", requestId: nextFrame.requestId, result: { status: "succeeded", output: "Late result." },
      }));
      expect((await list())[0]).toMatchObject({ id: second.id, status: "cancelled", output: null });
      const [registration] = await db.select().from(hosts).where(eq(hosts.tokenHash, hashSecret(token)));
      for (const change of ["disabled", "replaced", "revoked"] as const) {
        const request = awaitRequest();
        const response = await start();
        expect(response.statusCode).toBe(202);
        const dispatch = await request as TaskRunRequest;
        if (change === "disabled") {
          await db.update(agentHosts).set({ enabled: false }).where(eq(agentHosts.hostId, registration!.id));
        } else {
          await db.update(hosts).set(change === "replaced" ? { connectionId: randomUUID() } : { status: "revoked" })
            .where(eq(hosts.id, registration!.id));
        }
        socket.send(JSON.stringify({ t: "task.run.response", requestId: dispatch.requestId,
          result: { status: "succeeded", output: "Obsolete result" } }));
        await vi.waitFor(async () => expect((await list())[0]).toMatchObject({ id: dispatch.runId, status: "failed", output: null }));
        await db.update(agentHosts).set({ enabled: true }).where(eq(agentHosts.hostId, registration!.id));
        await db.update(hosts).set({ connectionId: registration!.connectionId, status: "online" }).where(eq(hosts.id, registration!.id));
      }
      expect((await resolve()).statusCode).toBe(200);
    } finally {
      socket.terminate();
    }
  }, 30_000);

  it("registers immutable manifests and limits approval to the host owner's declared capabilities", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Extension test" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const directory = `/api/servers/${serverId}/extensions`;
    const manifest = {
      slug: "file-preview", name: "File Preview", version: "1.0.0", protocolVersion: 1,
      operatingSystems: ["linux"], capabilities: ["resource.read", "snapshot.create"],
      resources: [{ type: "document", extensions: [".txt"] }], snapshotFormat: "metadata-json",
    };
    expect((await inject({
      method: "POST", url: directory, headers, payload: { ...manifest, command: "undeclared" },
    })).statusCode).toBe(400);
    const registered = await inject({ method: "POST", url: directory, headers, payload: manifest });
    expect(registered.statusCode).toBe(201);
    const { id: manifestId } = registered.json<{ id: string }>();
    expect((await inject({ method: "POST", url: directory, headers, payload: manifest })).statusCode).toBe(409);
    expect((await inject({ url: directory, headers })).json()).toEqual([
      expect.objectContaining({ id: manifestId, manifest }),
    ]);

    const hostResponse = await inject({
      method: "POST", url: "/api/hosts", headers, payload: { machine: "Approved host" },
    });
    const { id: hostId } = hostResponse.json<{ id: string }>();
    const approvalPath = `/api/hosts/${hostId}/extensions/${manifestId}/approval`;
    const approvalsPath = `/api/hosts/${hostId}/extensions`;
    const [anotherUser] = await db.insert(users).values({ githubId: "extension-test-user", handle: "other" }).returning();
    if (!anotherUser) throw new Error("Could not create another user");
    const secret = randomBytes(32).toString("base64url");
    const otherHeaders = { cookie: `session=${secret}` };
    await db.insert(sessions).values({
      userId: anotherUser.id, secretHash: hashSecret(secret), expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await inject({
      method: "PUT", url: approvalPath, headers: otherHeaders, payload: { capabilities: ["resource.read"] },
    })).statusCode).toBe(404);
    expect((await inject({
      method: "PUT", url: approvalPath, headers, payload: { capabilities: ["resource.write"] },
    })).statusCode).toBe(400);
    expect((await inject({
      method: "PUT", url: approvalPath, headers, payload: { capabilities: ["resource.read"] },
    })).statusCode).toBe(200);
    const approvals = await inject({ url: approvalsPath, headers });
    expect(approvals.headers["cache-control"]).toBe("no-store");
    expect(hostExtensionApprovalRecordSchema.array().parse(approvals.json())).toEqual([
      expect.objectContaining({ hostId, manifestId, approvedBy: userId, capabilities: ["resource.read"] }),
    ]);
    const revised = await inject({
      method: "POST", url: directory, headers, payload: { ...manifest, version: "2.0.0" },
    });
    expect(revised.statusCode).toBe(201);
    expect((await inject({ url: approvalsPath, headers })).json()).toHaveLength(1);
    expect((await inject({ method: "DELETE", url: approvalPath, headers })).statusCode).toBe(204);
    expect((await inject({ url: approvalsPath, headers })).json()).toEqual([]);
  }, 30_000);

  it("moves internal credits once per request and prevents concurrent overspending", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({ method: "POST", url: "/api/servers", headers, payload: { name: "Credit ledger test" } });
    expect(workspace.statusCode).toBe(201);
    const { id: serverId } = workspace.json<{ id: string }>();
    const agent = await inject({
      method: "POST", url: `/api/servers/${serverId}/agents`, headers, payload: { name: "credit-agent" },
    });
    const host = await inject({ method: "POST", url: "/api/hosts", headers, payload: { machine: "credit host" } });
    expect(agent.statusCode).toBe(201);
    expect(host.statusCode).toBe(201);
    const agentAccount = { kind: "agent", id: agent.json<{ id: string }>().id };
    const hostAccount = { kind: "host", id: host.json<{ id: string }>().id };
    const url = `/api/servers/${serverId}/credits`;
    const accountList = `${url}/accounts`;
    expect((await inject({ url: `${accountList}?kind=host` })).statusCode).toBe(401);
    expect((await inject({ url: `${accountList}?kind=host&after=invalid`, headers })).statusCode).toBe(400);
    const catalog = async (kind: "agent" | "host") => {
      const response = await inject({ url: `${accountList}?kind=${kind}`, headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      return creditAccountPageSchema.parse(response.json()).accounts;
    };
    const [otherOwner] = await db.insert(users).values({ githubId: randomUUID(), handle: "credit-catalog-member" }).returning();
    await db.insert(members).values({ serverId, userId: otherOwner!.id });
    const [linkedHost, unlinkedHost] = await db.insert(hosts).values([
      { ownerId: otherOwner!.id, machineLabel: "Attached member host", tokenHash: hashSecret(randomUUID()) },
      { ownerId: otherOwner!.id, machineLabel: "Unattached member host", tokenHash: hashSecret(randomUUID()) },
    ]).returning();
    await db.insert(agentHosts).values({ agentId: agentAccount.id, hostId: linkedHost!.id });
    expect(await catalog("agent")).toEqual([{ ...agentAccount, label: "credit-agent" }]);
    expect(await catalog("host")).toContainEqual({ ...hostAccount, label: "credit host" });
    expect(await catalog("host")).toContainEqual({ kind: "host", id: linkedHost!.id, label: "Attached member host" });
    expect((await catalog("host")).map(({ id }) => id)).not.toContain(unlinkedHost!.id);

    const grant = { requestId: randomUUID(), to: agentAccount, amount: 10, reason: "Pilot allocation" };
    expect((await inject({ method: "POST", url, payload: grant })).statusCode).toBe(401);
    const inserted = await inject({ method: "POST", url, headers, payload: grant });
    expect(inserted.statusCode).toBe(201);
    const replay = await inject({ method: "POST", url, headers, payload: grant });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(inserted.json());
    expect((await inject({ method: "POST", url, headers, payload: { ...grant, amount: 11 } })).statusCode).toBe(409);
    expect((await inject({
      method: "POST", url, headers, payload: { ...grant, requestId: randomUUID(), to: { kind: "host", id: randomUUID() } },
    })).statusCode).toBe(404);

    const transfers = await Promise.all([randomUUID(), randomUUID()].map((requestId) => inject({
      method: "POST", url, headers, payload: { requestId, from: agentAccount, to: hostAccount, amount: 7, reason: "Host allocation" },
    })));
    expect(transfers.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409]);
    const agentLedger = await inject({ url: `${url}?kind=agent&id=${agentAccount.id}`, headers });
    const hostLedger = await inject({ url: `${url}?kind=host&id=${hostAccount.id}`, headers });
    expect(creditLedgerSchema.parse(agentLedger.json())).toMatchObject({ balance: "3", entries: expect.any(Array) });
    expect(creditLedgerSchema.parse(hostLedger.json())).toMatchObject({ balance: "7", entries: expect.any(Array) });
    expect(agentLedger.json<{ entries: unknown[] }>().entries).toHaveLength(2);
    expect(hostLedger.json<{ entries: unknown[] }>().entries).toHaveLength(1);
    await db.update(hosts).set({ status: "revoked" }).where(eq(hosts.id, hostAccount.id));
    expect((await catalog("host")).map(({ id }) => id)).not.toContain(hostAccount.id);
    expect((await inject({ url: `${url}?kind=host&id=${hostAccount.id}`, headers })).json()).toMatchObject({ balance: "7" });
    const audit = `/api/servers/${serverId}/audit/export`;
    expect((await inject({ url: audit })).statusCode).toBe(401);
    expect((await inject({ url: `${audit}?after=broken`, headers })).statusCode).toBe(400);
    const first = await inject({ url: `${audit}?limit=1`, headers });
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    const page = auditPageSchema.parse(first.json());
    expect(page.events).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();
    const next = await inject({ url: `${audit}?limit=1&after=${page.nextCursor}`, headers });
    expect(next.statusCode).toBe(200);
    const older = auditPageSchema.parse(next.json());
    expect(older.events).toHaveLength(1);
    expect(older.nextCursor).toBeNull();
    const [newest, oldest] = [...page.events, ...older.events];
    expect([newest!.action, oldest!.action].sort()).toEqual(["credit.issued", "credit.transferred"]);
    expect(`${newest!.at}:${newest!.id}` > `${oldest!.at}:${oldest!.id}`).toBe(true);
    expect(first.body + next.body).not.toContain("Pilot allocation");
    const channel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "private", kind: "task" },
    });
    const { id: channelId } = channel.json<{ id: string }>();
    const task = await inject({
      method: "POST", url: `/api/channels/${channelId}/tasks`, headers, payload: { title: "Private audit fixture" },
    });
    expect(task.statusCode).toBe(201);
    const [auditor] = await db.insert(users).values({ githubId: "audit-reader-test", handle: "auditor" }).returning();
    if (!auditor) throw new Error("Could not create auditor");
    const auditSecret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: auditor.id, secretHash: hashSecret(auditSecret), expiresAt: new Date(Date.now() + 60_000),
    });
    const auditorHeaders = { cookie: `session=${auditSecret}` };
    expect((await inject({ url: audit, headers: auditorHeaders })).statusCode).toBe(403);
    expect((await inject({ url: `${accountList}?kind=host`, headers: auditorHeaders })).statusCode).toBe(403);
    const role = await inject({
      method: "POST", url: `/api/servers/${serverId}/roles`, headers,
      payload: { name: "Auditor", permissions: permissions.manageRoles | permissions.manageMembers | permissions.readMessages },
    });
    expect(role.statusCode).toBe(201);
    const { id: roleId } = role.json<{ id: string }>();
    expect((await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers, payload: { userId: auditor.id, roleId },
    })).statusCode).toBe(201);
    const visible = await inject({ url: audit, headers: auditorHeaders });
    expect(visible.json<{ events: unknown[] }>().events).toContainEqual(expect.objectContaining({ action: "task.posted", channelId }));
    expect((await inject({
      method: "PUT", url: `/api/channels/${channelId}/role-restrictions/${roleId}`,
      headers, payload: { denied: permissions.readMessages },
    })).statusCode).toBe(200);
    const restricted = await inject({ url: audit, headers: auditorHeaders });
    expect(restricted.statusCode).toBe(200);
    expect(restricted.json<{ events: unknown[] }>().events).toHaveLength(2);
    expect(restricted.body).not.toContain(channelId);


  }, 30_000);

  it("searches memory within the selected scope without exposing private channel or agent notes", async () => {
    const headers = { cookie: `session=${sessionSecret}` };
    const created = await inject({ method: "POST", url: "/api/servers", headers, payload: { name: "Memory fixture" } });
    expect(created.statusCode).toBe(201);
    const { id: serverId } = created.json<{ id: string }>();
    const channel = await inject({
      method: "POST", url: `/api/servers/${serverId}/channels`, headers, payload: { name: "private" },
    });
    const agent = await inject({
      method: "POST", url: `/api/servers/${serverId}/agents`, headers, payload: { name: "memory-agent" },
    });
    const channelId = channel.json<{ id: string }>().id;
    const agentId = agent.json<{ id: string }>().id;
    const url = `/api/servers/${serverId}/memory`;
    const [teammate] = await db.insert(users).values({ githubId: "memory-reader", handle: "memory-reader" }).returning();
    if (!teammate) throw new Error("Could not create memory reader");
    const secret = randomBytes(32).toString("base64url");
    await db.insert(sessions).values({
      userId: teammate.id, secretHash: hashSecret(secret), expiresAt: new Date(Date.now() + 60_000),
    });
    const teammateHeaders = { cookie: `session=${secret}` };
    const role = await inject({
      method: "POST", url: `/api/servers/${serverId}/roles`, headers,
      payload: { name: "Memory writer", permissions: permissions.readMessages | permissions.sendMessages },
    });
    const { id: roleId } = role.json<{ id: string }>();
    expect((await inject({
      method: "POST", url: `/api/servers/${serverId}/members`, headers, payload: { userId: teammate.id, roleId },
    })).statusCode).toBe(201);
    expect((await inject({
      method: "PUT", url: `/api/channels/${channelId}/role-restrictions/${roleId}`,
      headers, payload: { denied: permissions.readMessages },
    })).statusCode).toBe(200);
    const note = await inject({ method: "POST", url, headers, payload: { scope: "workspace", body: "Release checklist" } });
    expect(note.statusCode).toBe(201);
    for (const [scope, targetId] of [["channel", channelId], ["agent", agentId]]) {
      expect((await inject({
        method: "POST", url, headers, payload: { scope, targetId, body: "Release private note" },
      })).statusCode).toBe(201);
      expect((await inject({ url: `${url}?scope=${scope}&targetId=${targetId}&q=release`, headers })).json()).toHaveLength(1);
      expect((await inject({ url: `${url}?scope=${scope}&targetId=${targetId}`, headers: teammateHeaders })).statusCode).toBe(403);
    }
    expect((await inject({ url: `${url}?scope=workspace&q=release`, headers: teammateHeaders })).json())
      .toEqual([expect.objectContaining({ body: "Release checklist" })]);
    expect((await inject({ url: `${url}?scope=workspace&q=unmatched`, headers })).json()).toEqual([]);
    const notePath = `${url}/${note.json<{ id: string }>().id}`;
    expect((await inject({ method: "DELETE", url: notePath, headers: teammateHeaders })).statusCode).toBe(404);
    expect((await inject({ method: "DELETE", url: notePath, headers })).statusCode).toBe(204);
    expect((await inject({ url: `${url}?scope=workspace`, headers })).json()).toEqual([]);
    const restrict = (denied: number) => inject({ method: "PUT", url: `/api/channels/${channelId}/role-restrictions/${roleId}`,
      headers, payload: { denied } });
    expect((await restrict(0)).statusCode).toBe(200);
    for (const scope of ["channel", "workspace"]) {
      const saved = await inject({ method: "POST", url, headers: teammateHeaders,
        payload: { scope, ...(scope === "channel" && { targetId: channelId }), body: "Retained note" } });
      expect(saved.statusCode).toBe(201);
      if (scope === "channel") expect((await restrict(permissions.sendMessages)).statusCode).toBe(200);
      else await db.delete(members).where(and(eq(members.serverId, serverId), eq(members.userId, teammate.id)));
      expect((await inject({ method: "DELETE", url: `${url}/${saved.json().id}`, headers: teammateHeaders })).statusCode).toBe(403);
      const search = scope === "channel" ? `scope=channel&targetId=${channelId}` : "scope=workspace";
      const retained = await inject({ url: `${url}?${search}`, headers });
      expect(retained.json()).toContainEqual(expect.objectContaining({ id: saved.json().id }));
    }
  }, 30_000);

  it("rotates host tokens and expires hosts that miss heartbeats", async () => {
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
});
