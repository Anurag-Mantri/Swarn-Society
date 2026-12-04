import { type TaskBidRequest, type TaskRun, type TaskRunRequest } from "@swarmroom/protocol";
import { eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { db, pool } from "../db/index.js";
import { knowledgeSources } from "../db/knowledge-schema.js";
import { agentHosts, agents, hosts, sessions, taskPosts, users } from "../db/schema.js";
import { app } from "../index.js";
import { permissions } from "../permissions.js";
import { hashSecret } from "../security.js";
import type { ScenarioFixture } from "./fixture.js";
import { nextWebSocketFrame } from "./websocket.js";

export function registerTaskScenarios(fixture: ScenarioFixture) {
  const { inject, sessionSecret } = fixture;

  it("allows one concurrent claim for an open task and restricts claims to owned agents", async () => {
    const { userId } = fixture;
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

  it("requires the task author to approve a teammate's proposed contract", async () => {
    const { userId } = fixture;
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

  it("records independent task reviews and aggregates outcome evidence within its channel", async () => {
    const { userId } = fixture;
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
    const { userId } = fixture;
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

  it("accepts a model bid from an opted-in owner's host and waits for explicit human approval", async () => {
    const { userId } = fixture;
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

  it("runs a claimed task once, records its result, and lets the author stop an active attempt", async () => {
    const { userId } = fixture;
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

  it.each([
    ["shared intent", "bid"], ["shared agent", "bid"],
    ["shared intent", "claim"], ["shared agent", "claim"],
  ] as const)("serializes concurrent assignments with a %s through %s", async (boundary, method) => {
    const { userId } = fixture;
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
}
