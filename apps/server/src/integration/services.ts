import { auditPageSchema, creditAccountPageSchema, creditLedgerSchema, hostExtensionApprovalRecordSchema, type VoiceTokenRequest } from "@swarmroom/protocol";
import { and, eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { db } from "../db/index.js";
import { agentHosts, hosts, members, sessions, users } from "../db/schema.js";
import { app } from "../index.js";
import { permissions } from "../permissions.js";
import { hashSecret } from "../security.js";
import type { ScenarioFixture } from "./fixture.js";
import { nextWebSocketFrame } from "./websocket.js";

export function registerServicesScenarios(fixture: ScenarioFixture) {
  const { inject, sessionSecret } = fixture;

  it("restricts LiveKit joins to the selected host and derives listen-only grants from channel access", async () => {
    const { userId } = fixture;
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

  it("registers immutable manifests and limits approval to the host owner's declared capabilities", async () => {
    const { userId } = fixture;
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
    const { userId } = fixture;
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
    const { userId } = fixture;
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
}
