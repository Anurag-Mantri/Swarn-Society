import { workspaceSnapshotBranch } from "@swarmroom/protocol";
import { and, eq, sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { db, pool } from "../db/index.js";
import { knowledgeEdges, knowledgeEdgeSources, knowledgeSources } from "../db/knowledge-schema.js";
import { agents, channels, members, messages, sessions, taskPosts, users } from "../db/schema.js";
import { backfillKnowledgeGraph } from "../knowledge/backfill.js";
import { rebuildKnowledgeGraph } from "../knowledge/rebuild.js";
import { recordKnowledgeEvent, storeKnowledgeEvent } from "../knowledge/storage.js";
import { permissions } from "../permissions.js";
import { hashSecret } from "../security.js";
import type { ScenarioFixture } from "./fixture.js";

export function registerKnowledgeScenarios(fixture: ScenarioFixture) {
  const { inject, sessionSecret } = fixture;

  it("stores immutable graph provenance and confines it to its workspace and channel", async () => {
    const { userId } = fixture;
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
    const { userId } = fixture;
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

  it("accepts scoped GitHub receipts from the workspace owner and records the reporter", async () => {
    const { userId } = fixture;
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
    const { userId } = fixture;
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

  it("waits for a live graph writer and rolls back repairs on a later invalid source", async () => {
    const { userId } = fixture;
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
}
