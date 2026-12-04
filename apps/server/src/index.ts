import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { loadOidcWorkspaces } from "./auth/oidc-settings.js";
import { githubAuthRoutes } from "./routes/github-auth.js";
import { workspaceAdminRoutes } from "./routes/workspace-admin.js";
import { hostManagementRoutes } from "./routes/host-management.js";
import { workspaceOidcRoutes } from "./routes/oidc.js";
import { config } from "./config.js";
import { createReadinessPool } from "./db/readiness.js";
import { creditRoutes } from "./routes/credits.js";
import { healthRoutes } from "./routes/health.js";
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
import { refreshWorkspaceCollaborators, workspaceCollaborationRoutes } from "./routes/workspace-collaboration.js";
import { taskMetricsRoutes } from "./routes/task-metrics.js";
import { taskResolutionRoutes } from "./routes/task-resolution.js";
import { taskBidRoutes } from "./routes/task-bids.js";
import { taskReputationRoutes } from "./routes/task-reputation.js";
import { taskRunRoutes } from "./routes/task-runs.js";
import { taskPostRoutes } from "./routes/task-posts.js";
import { workspaceFileRoutes } from "./routes/workspace-files.js";
import { workspaceAccessRoutes } from "./routes/workspace-access.js";
import { workspaceDirectoryRoutes } from "./routes/workspace-directory.js";
import { voiceRoutes } from "./routes/voice.js";
import { agentDirectoryRoutes } from "./routes/agent-directory.js";
import { taskBidSuggestionRoutes } from "./routes/task-bid-suggestions.js";

import {
  bidConnections, disconnectHostById, isAgentReady, realtimeRoutes, refreshUserWorkspaceAccess, taskRunConnections, voiceConnections,
} from "./realtime/gateway.js";

export { expireStaleHosts, flushHostStatusUpdates } from "./realtime/gateway.js";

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
  preClose(done) {
    const server = this.websocketServer;
    const deadline = setTimeout(() => {
      for (const socket of server.clients) socket.terminate();
    }, 1_000);
    deadline.unref();
    for (const socket of server.clients) socket.close(1001, "Control plane shutting down");
    server.close((error) => {
      clearTimeout(deadline);
      done(error);
    });
  },
});
await app.register(workspaceOidcRoutes, { providers: ssoProviders, publicOrigin });
await app.register(githubAuthRoutes);
await app.register(workspaceAdminRoutes, {
  onRoleRevoked(serverId, userId) {
    refreshWorkspaceCollaborators(serverId, userId);
    refreshUserWorkspaceAccess(userId);
  },
});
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

await app.register(hostManagementRoutes, { disconnect: disconnectHostById });
await app.register(voiceRoutes, voiceConnections);
await app.register(taskBidSuggestionRoutes, bidConnections);
await app.register(taskRunRoutes, taskRunConnections);
await app.register(agentDirectoryRoutes, { isReady: isAgentReady });
await app.register(realtimeRoutes);

const readinessPool = createReadinessPool(config.databaseUrl);
readinessPool.on("error", () => app.log.warn("PostgreSQL closed an idle readiness connection"));
app.addHook("onClose", async () => { await readinessPool.end(); });
await app.register(healthRoutes, { checkDatabase: () => readinessPool.query("SELECT 1") });
