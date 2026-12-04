import { extensionManifestRecordSchema, hostExtensionApprovalRecordSchema, type ExtensionCapability, type ExtensionManifest } from '@swarmroom/protocol';
import { auditPageSchema, creditAccountPageSchema, creditLedgerSchema, type CreditAccount, type CreditEntryInput } from '@swarmroom/protocol';
import { taskRunSchema, taskRunListSchema } from '@swarmroom/protocol';
import { workspaceAgentSchema, createdAgentSchema, agentHostSchema, assignedHostSchema, personalHostSchema, registeredHostSchema, rotatedHostSchema, revokedHostSchema } from '@swarmroom/protocol';
import { workspaceAccessSchema, workspaceRoleSchema, workspaceMemberSchema, membershipResultSchema, channelRestrictionListSchema, channelRestrictionSchema } from '@swarmroom/protocol';
import { taskBidCandidatesSchema, agentBidResultSchema } from '@swarmroom/protocol';
import { channelUnreadSchema, channelReadAckSchema } from '@swarmroom/protocol';
import { voiceJoinSchema, voiceSettingsSchema, voiceHostSelectionSchema } from '@swarmroom/protocol';
import { agentReputationSchema, taskReputationStateSchema, taskReputationReviewSchema, type TaskReputationInput } from '@swarmroom/protocol';
import { knowledgeExtractionInputSchema, knowledgeProposalImportResultSchema, type KnowledgeProposalFile } from '@swarmroom/protocol';
import { githubCommitImportResultSchema, type GitHubCommitReceipt } from '@swarmroom/protocol';
import { knowledgeReviewCandidateSchema, savedKnowledgeReviewSchema, type KnowledgeReview } from '@swarmroom/protocol';
import { memoryNoteSchema, memoryAgentSchema, type MemoryScope } from '@swarmroom/protocol';
import { knowledgeOverviewSchema, taskCoordinationMetricsSchema, taskClaimantSchema, taskPostSchema, taskBidSchema, type TaskBidInput, type TaskResolution } from '@swarmroom/protocol';
import { workspaceSnapshotSchema, channelKindSchema, type ChannelKind } from '@swarmroom/protocol';
import { z } from 'zod';

const profile = z.object({ id: z.uuid(), handle: z.string(), avatarUrl: z.string().nullable() });
const workspace = z.object({ id: z.uuid(), name: z.string(), ownerId: z.uuid() });
const channel = z.object({ id: z.uuid(), name: z.string(), kind: channelKindSchema, serverId: z.uuid().optional() });
const workspaceFile = z.object({ id: z.uuid(), path: z.string() });
export type WorkspaceFile = z.infer<typeof workspaceFile>;
const message = z.object({
  id: z.uuid(), channelId: z.uuid(), threadId: z.uuid().nullable(), body: z.string(),
  authorId: z.string(), authorKind: z.enum(['user', 'agent', 'system']), createdAt: z.iso.datetime(),
});
export type Profile = z.infer<typeof profile>;
export type Workspace = z.infer<typeof workspace>;
export type Channel = z.infer<typeof channel>;
export type Message = z.infer<typeof message>;

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function request<T>(schema: z.ZodType<T>, path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  if (!response.ok) {
    const error: unknown = await response.json().catch(() => null);
    const message = typeof error === 'object' && error !== null && 'error' in error && typeof error.error === 'string'
      ? error.error
      : 'The request failed. Try again.';
    throw new ApiError(response.status, message);
  }
  const result = schema.safeParse(response.status === 204 ? undefined : await response.json());
  if (!result.success) throw new ApiError(response.status, 'The server returned an unexpected response. Reload and try again.');
  return result.data;
}

function post<T>(schema: z.ZodType<T>, path: string, body?: object): Promise<T> {
  return request(schema, path, {
    method: 'POST',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
}

export const api = {
  profile: () => request(profile, '/api/me'),
  workspaces: () => request(workspace.array(), '/api/servers'),
  workspaceAccess: (workspaceId: string) =>
    request(workspaceAccessSchema, `/api/servers/${encodeURIComponent(workspaceId)}/access`),
  auditPage: async (workspaceId: string, after: string | null, signal: AbortSignal) => {
    const params = new URLSearchParams({ limit: '500' });
    if (after) params.set('after', after);
    const page = await request(auditPageSchema, `/api/servers/${encodeURIComponent(workspaceId)}/audit/export?${params}`, { signal });
    if (page.serverId !== workspaceId) throw new Error('The server returned an audit export for another workspace.');
    return page;
  },
  creditAccounts: async (workspaceId: string, kind: CreditAccount['kind'], after: string | null, signal: AbortSignal) => {
    const query = new URLSearchParams({ kind });
    if (after) query.set('after', after);
    return request(creditAccountPageSchema, `/api/servers/${encodeURIComponent(workspaceId)}/credits/accounts?${query}`, { signal });
  },
  recordCredit: (workspaceId: string, entry: CreditEntryInput) =>
    post(creditLedgerSchema.shape.entries.element, `/api/servers/${encodeURIComponent(workspaceId)}/credits`, entry),
  creditLedger: async (workspaceId: string, { kind, id }: CreditAccount, signal: AbortSignal) => {
    const query = new URLSearchParams({ kind, id });
    const ledger = await request(creditLedgerSchema, `/api/servers/${encodeURIComponent(workspaceId)}/credits?${query}`, { signal });
    if (ledger.entries.some((entry) => entry.serverId !== workspaceId)) {
      throw new Error('The server returned an invalid credit ledger.');
    }
    return ledger;
  },
  extensions: async (workspaceId: string, signal: AbortSignal) => {
    const records = await request(extensionManifestRecordSchema.array(), `/api/servers/${encodeURIComponent(workspaceId)}/extensions`, { signal });
    if (records.some((record) => record.serverId !== workspaceId)) throw new Error('The server returned an invalid extension registry.');
    return records;
  },
  registerExtension: async (workspaceId: string, manifest: ExtensionManifest) => {
    const record = await post(extensionManifestRecordSchema, `/api/servers/${encodeURIComponent(workspaceId)}/extensions`, manifest);
    if (record.serverId !== workspaceId) throw new Error('The server returned an invalid manifest record.');
    return record;
  },
  extensionApprovals: async (hostId: string, signal: AbortSignal) => {
    const approvals = await request(hostExtensionApprovalRecordSchema.array(), `/api/hosts/${encodeURIComponent(hostId)}/extensions`, { signal });
    if (approvals.some((record) => record.hostId !== hostId)) {
      throw new Error('The server returned an invalid host approval list.');
    }
    return approvals;
  },
  approveExtension: async (hostId: string, manifestId: string, capabilities: ExtensionCapability[]) => {
    const approval = await request(hostExtensionApprovalRecordSchema,
      `/api/hosts/${encodeURIComponent(hostId)}/extensions/${encodeURIComponent(manifestId)}/approval`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ capabilities }) },
    );
    if (approval.hostId !== hostId || approval.manifestId !== manifestId) {
      throw new Error('The server returned an invalid host approval.');
    }
    return approval;
  },
  revokeExtensionApproval: (hostId: string, manifestId: string) =>
    request(z.undefined(), `/api/hosts/${encodeURIComponent(hostId)}/extensions/${encodeURIComponent(manifestId)}/approval`, {
      method: 'DELETE',
    }),
  workspaceRoles: (workspaceId: string) =>
    request(workspaceRoleSchema.array(), `/api/servers/${encodeURIComponent(workspaceId)}/roles`),
  createRole: (workspaceId: string, name: string, permissions: number) =>
    post(workspaceRoleSchema, `/api/servers/${encodeURIComponent(workspaceId)}/roles`, { name, permissions }),
  workspaceMembers: (workspaceId: string) =>
    request(workspaceMemberSchema.array(), `/api/servers/${encodeURIComponent(workspaceId)}/members`),
  addWorkspaceMember: (workspaceId: string, userId: string, roleId?: string) =>
    post(membershipResultSchema, `/api/servers/${encodeURIComponent(workspaceId)}/members`, { userId, roleId }),
  revokeMemberRole: (workspaceId: string, userId: string, roleId: string) =>
    request(z.undefined(),
      `/api/servers/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`,
      { method: 'DELETE' },
    ),
  channelRestrictions: (channelId: string) =>
    request(channelRestrictionListSchema, `/api/channels/${encodeURIComponent(channelId)}/role-restrictions`),
  saveChannelRestriction: (channelId: string, roleId: string, denied: number) =>
    request(channelRestrictionSchema, `/api/channels/${encodeURIComponent(channelId)}/role-restrictions/${encodeURIComponent(roleId)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ denied }),
    }),
  createWorkspace: (name: string) => post(workspace, '/api/servers', { name }),
  createChannel: (workspaceId: string, name: string, kind: ChannelKind) =>
    post(channel, `/api/servers/${encodeURIComponent(workspaceId)}/channels`, { name, kind }),
  unreadChannels: (serverId: string) =>
    request(channelUnreadSchema.array(), `/api/servers/${encodeURIComponent(serverId)}/unread`),
  markChannelRead: (channelId: string, messageId: string) =>
    post(channelReadAckSchema, `/api/channels/${encodeURIComponent(channelId)}/read`, { messageId }),
  workspaceAgents: (workspaceId: string) =>
    request(workspaceAgentSchema.array(), `/api/servers/${encodeURIComponent(workspaceId)}/agents`),
  createAgent: (workspaceId: string, name: string, role: string) =>
    post(createdAgentSchema, `/api/servers/${encodeURIComponent(workspaceId)}/agents`, { name, role }),
  agentHosts: (agentId: string) =>
    request(agentHostSchema.array(), `/api/agents/${encodeURIComponent(agentId)}/hosts`),
  authorizeAgentHost: (agentId: string, hostId: string, priority: number) =>
    post(assignedHostSchema, `/api/agents/${encodeURIComponent(agentId)}/hosts`, { hostId, priority }),
  personalHosts: () => request(personalHostSchema.array(), '/api/hosts'),
  registerHost: (machine: string) => post(registeredHostSchema, '/api/hosts', { machine }),
  rotateHost: (hostId: string) => post(rotatedHostSchema, `/api/hosts/${encodeURIComponent(hostId)}/rotate`),
  revokeHost: (hostId: string) => request(revokedHostSchema, `/api/hosts/${encodeURIComponent(hostId)}`, { method: 'DELETE' }),
  messages: (channelId: string, threadId?: string) => request(message.array(),
    `/api/channels/${encodeURIComponent(channelId)}/messages${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ''}`
  ),
  files: (workspaceId: string) => request(workspaceFile.array(), `/api/servers/${encodeURIComponent(workspaceId)}/files`),
  createFile: (workspaceId: string, path: string) =>
    post(workspaceFile, `/api/servers/${encodeURIComponent(workspaceId)}/files`, { path }),
  snapshot: (workspaceId: string) => request(workspaceSnapshotSchema, `/api/servers/${encodeURIComponent(workspaceId)}/files/snapshot`),
  tasks: (channelId: string) => request(taskPostSchema.array(), `/api/channels/${encodeURIComponent(channelId)}/tasks`),
  taskClaimants: (channelId: string) => request(taskClaimantSchema.array(), `/api/channels/${encodeURIComponent(channelId)}/tasks/claimants`),
  createTask: (channelId: string, title: string, description: string, intent?: string, parentTaskId?: string) =>
    post(taskPostSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks`, { title, description, intent, parentTaskId }),
  claimTask: (channelId: string, taskId: string, agentId: string) =>
    post(taskPostSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/claim`, { agentId }),
  taskBids: (channelId: string, taskId: string) =>
    request(taskBidSchema.array(), `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids`),
  taskBidCandidates: (channelId: string, taskId: string) =>
    request(taskBidCandidatesSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids/suggest`),
  requestAgentBid: (channelId: string, taskId: string, agentId: string) =>
    post(agentBidResultSchema,
      `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids/suggest`, { agentId }
    ),
  placeBid: (channelId: string, taskId: string, bid: TaskBidInput) =>
    post(taskBidSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids`, bid),
  approveBid: (channelId: string, taskId: string, bidId: string) =>
    post(taskPostSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids/${encodeURIComponent(bidId)}/approve`),
  resolveTask: (channelId: string, taskId: string, resolution: TaskResolution, result: string) =>
    post(taskPostSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/resolve`, { resolution, result }),
  taskMetrics: (channelId: string, days: string) => request(taskCoordinationMetricsSchema,
    `/api/channels/${encodeURIComponent(channelId)}/tasks/metrics?days=${encodeURIComponent(days)}`),
  taskRuns: (channelId: string, taskId: string) =>
    request(taskRunListSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/runs`),
  runTask: (channelId: string, taskId: string, requestId: string) =>
    post(taskRunSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/runs`, { requestId }),
  cancelTaskRun: (channelId: string, taskId: string, runId: string) =>
    post(taskRunSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/cancel`),
  agentReputation: (channelId: string) =>
    request(agentReputationSchema.array(), `/api/channels/${encodeURIComponent(channelId)}/tasks/reputation`),
  taskReputation: (channelId: string, taskId: string) =>
    request(taskReputationStateSchema,
      `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/reputation`
    ),
  reviewTask: (channelId: string, taskId: string, review: TaskReputationInput) =>
    post(taskReputationReviewSchema, `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/reputation`, review),
  knowledge: (serverId: string, channelId?: string) => request(knowledgeOverviewSchema,
    `/api/servers/${encodeURIComponent(serverId)}/knowledge${channelId ? `?channelId=${encodeURIComponent(channelId)}` : ""}`),
  importCommitReceipt: (serverId: string, receipt: GitHubCommitReceipt) =>
    post(githubCommitImportResultSchema, `/api/servers/${encodeURIComponent(serverId)}/knowledge/commit-receipts`, receipt),
  extractionInputPath: (channelId: string, messageId: string) =>
    `/api/channels/${encodeURIComponent(channelId)}/knowledge/extraction-input?messageId=${encodeURIComponent(messageId)}`,
  extractionInput: (channelId: string, messageId: string) =>
    request(knowledgeExtractionInputSchema, api.extractionInputPath(channelId, messageId)),
  importKnowledgeProposal: (proposal: KnowledgeProposalFile) =>
    post(knowledgeProposalImportResultSchema, `/api/channels/${encodeURIComponent(proposal.channelId)}/knowledge/proposals`, proposal),
  knowledgeReviews: (serverId: string) =>
    request(knowledgeReviewCandidateSchema.array(), `/api/servers/${encodeURIComponent(serverId)}/knowledge/reviews`),
  decideKnowledgeReview: (serverId: string, edgeId: string, review: KnowledgeReview) =>
    post(savedKnowledgeReviewSchema, `/api/servers/${encodeURIComponent(serverId)}/knowledge/reviews/${encodeURIComponent(edgeId)}`, review),
  memory: (id: string, scope: MemoryScope, q: string, targetId?: string) => {
    const query = new URLSearchParams({ scope, q });
    if (targetId) query.set('targetId', targetId);
    return request(memoryNoteSchema.array(), `/api/servers/${encodeURIComponent(id)}/memory?${query}`);
  },
  memoryAgents: (id: string) => request(memoryAgentSchema.array(), `/api/servers/${encodeURIComponent(id)}/memory/agents`),
  saveMemory: (id: string, scope: MemoryScope, body: string, targetId?: string) =>
    post(memoryNoteSchema, `/api/servers/${encodeURIComponent(id)}/memory`, { scope, body, targetId }),
  joinVoice: (channelId: string, signal: AbortSignal) =>
    request(voiceJoinSchema, `/api/channels/${encodeURIComponent(channelId)}/voice/join`, { method: 'POST', signal }),
  voiceSettings: (serverId: string) => request(voiceSettingsSchema, `/api/servers/${encodeURIComponent(serverId)}/voice`),
  setVoiceHost: (serverId: string, hostId: string | null) =>
    request(voiceHostSelectionSchema, `/api/servers/${encodeURIComponent(serverId)}/voice`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hostId }),
    }),
  signOut: () => post(z.object({ ok: z.boolean() }), '/auth/logout')
};
