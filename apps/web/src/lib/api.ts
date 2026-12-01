import { auditPageSchema, creditAccountPageSchema, creditLedgerSchema, extensionManifestRecordSchema, hostExtensionApprovalRecordSchema } from '@swarmroom/protocol';
import type {
  CreditAccount, CreditEntryInput, ExtensionCapability, ExtensionManifest, AgentReputation, ChannelKind, ChannelUnread, GitHubCommitReceipt, KnowledgeExtractionInput,
  KnowledgeOverview, KnowledgeProposalFile, KnowledgeReview, KnowledgeReviewCandidate, MemoryNote,
  MemoryScope, TaskBid, TaskBidInput, TaskBidCandidate, TaskClaimant, TaskCoordinationMetrics,
  TaskPost, TaskReputationInput, TaskReputationReview, TaskResolution, TaskRun, VoiceJoin,
  VoiceSettings,
  AgentHost, PersonalHost, WorkspaceAccess, WorkspaceAgent, WorkspaceMember, WorkspaceRole, ChannelRestriction,
} from '@swarmroom/protocol';

export type Profile = { id: string; handle: string; avatarUrl: string | null };
export type Workspace = { id: string; name: string; ownerId: string };
export type Channel = { id: string; name: string; kind: ChannelKind; serverId?: string };
export type WorkspaceFile = { id: string; path: string };
export type Message = {
  id: string;
  channelId: string;
  threadId: string | null;
  body: string;
  authorId: string;
  authorKind: string;
  createdAt: string;
};

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  if (!response.ok) {
    const error: unknown = await response.json().catch(() => null);
    const message = typeof error === 'object' && error !== null && 'error' in error && typeof error.error === 'string'
      ? error.error
      : 'The request failed. Try again.';
    throw new ApiError(response.status, message);
  }
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

function post<T>(path: string, body?: object): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
}

export const api = {
  profile: () => request<Profile>('/api/me'),
  workspaces: () => request<Workspace[]>('/api/servers'),
  workspaceAccess: (workspaceId: string) =>
    request<WorkspaceAccess>(`/api/servers/${encodeURIComponent(workspaceId)}/access`),
  auditPage: async (workspaceId: string, after: string | null, signal: AbortSignal) => {
    const query = new URLSearchParams({ limit: '500' });
    if (after) query.set('after', after);
    const data = await request<unknown>(`/api/servers/${encodeURIComponent(workspaceId)}/audit/export?${query}`, { signal });
    const page = auditPageSchema.safeParse(data);
    if (!page.success || page.data.serverId !== workspaceId) throw new Error('The server returned an invalid audit page.');
    return page.data;
  },
  creditAccounts: async (workspaceId: string, kind: CreditAccount['kind'], after: string | null, signal: AbortSignal) => {
    const query = new URLSearchParams({ kind });
    if (after) query.set('after', after);
    const data = await request<unknown>(`/api/servers/${encodeURIComponent(workspaceId)}/credits/accounts?${query}`, { signal });
    const page = creditAccountPageSchema.safeParse(data);
    if (!page.success) throw new Error('The server returned an invalid credit account list.');
    return page.data;
  },
  recordCredit: (workspaceId: string, entry: CreditEntryInput) =>
    post<unknown>(`/api/servers/${encodeURIComponent(workspaceId)}/credits`, entry),
  creditLedger: async (workspaceId: string, { kind, id }: CreditAccount, signal: AbortSignal) => {
    const query = new URLSearchParams({ kind, id });
    const data = await request<unknown>(`/api/servers/${encodeURIComponent(workspaceId)}/credits?${query}`, { signal });
    const ledger = creditLedgerSchema.safeParse(data);
    if (!ledger.success || ledger.data.entries.some((entry) => entry.serverId !== workspaceId)) {
      throw new Error('The server returned an invalid credit ledger.');
    }
    return ledger.data;
  },
  extensions: async (workspaceId: string, signal: AbortSignal) => {
    const data = await request<unknown>(`/api/servers/${encodeURIComponent(workspaceId)}/extensions`, { signal });
    const manifests = extensionManifestRecordSchema.array().safeParse(data);
    if (!manifests.success || manifests.data.some((record) => record.serverId !== workspaceId)) {
      throw new Error('The server returned an invalid extension registry.');
    }
    return manifests.data;
  },
  registerExtension: async (workspaceId: string, manifest: ExtensionManifest) => {
    const data = await post<unknown>(`/api/servers/${encodeURIComponent(workspaceId)}/extensions`, manifest);
    const record = extensionManifestRecordSchema.safeParse(data);
    if (!record.success || record.data.serverId !== workspaceId) throw new Error('The server returned an invalid manifest record.');
    return record.data;
  },
  extensionApprovals: async (hostId: string, signal: AbortSignal) => {
    const data = await request<unknown>(`/api/hosts/${encodeURIComponent(hostId)}/extensions`, { signal });
    const approvals = hostExtensionApprovalRecordSchema.array().safeParse(data);
    if (!approvals.success || approvals.data.some((record) => record.hostId !== hostId)) {
      throw new Error('The server returned an invalid host approval list.');
    }
    return approvals.data;
  },
  approveExtension: async (hostId: string, manifestId: string, capabilities: ExtensionCapability[]) => {
    const data = await request<unknown>(
      `/api/hosts/${encodeURIComponent(hostId)}/extensions/${encodeURIComponent(manifestId)}/approval`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ capabilities }) },
    );
    const approval = hostExtensionApprovalRecordSchema.safeParse(data);
    if (!approval.success || approval.data.hostId !== hostId || approval.data.manifestId !== manifestId) {
      throw new Error('The server returned an invalid host approval.');
    }
    return approval.data;
  },
  revokeExtensionApproval: (hostId: string, manifestId: string) =>
    request<void>(`/api/hosts/${encodeURIComponent(hostId)}/extensions/${encodeURIComponent(manifestId)}/approval`, {
      method: 'DELETE',
    }),
  workspaceRoles: (workspaceId: string) =>
    request<WorkspaceRole[]>(`/api/servers/${encodeURIComponent(workspaceId)}/roles`),
  createRole: (workspaceId: string, name: string, permissions: number) =>
    post<WorkspaceRole>(`/api/servers/${encodeURIComponent(workspaceId)}/roles`, { name, permissions }),
  workspaceMembers: (workspaceId: string) =>
    request<WorkspaceMember[]>(`/api/servers/${encodeURIComponent(workspaceId)}/members`),
  addWorkspaceMember: (workspaceId: string, userId: string, roleId?: string) =>
    post<{ userId: string; roleId: string }>(`/api/servers/${encodeURIComponent(workspaceId)}/members`, { userId, roleId }),
  revokeMemberRole: (workspaceId: string, userId: string, roleId: string) =>
    request<void>(
      `/api/servers/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`,
      { method: 'DELETE' },
    ),
  channelRestrictions: (channelId: string) =>
    request<ChannelRestriction[]>(`/api/channels/${encodeURIComponent(channelId)}/role-restrictions`),
  saveChannelRestriction: (channelId: string, roleId: string, denied: number) =>
    request<ChannelRestriction>(`/api/channels/${encodeURIComponent(channelId)}/role-restrictions/${encodeURIComponent(roleId)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ denied }),
    }),
  createWorkspace: (name: string) => post<Workspace>('/api/servers', { name }),
  createChannel: (workspaceId: string, name: string, kind: ChannelKind) =>
    post<Channel>(`/api/servers/${encodeURIComponent(workspaceId)}/channels`, { name, kind }),
  unreadChannels: (serverId: string) =>
    request<ChannelUnread[]>(`/api/servers/${encodeURIComponent(serverId)}/unread`),
  markChannelRead: (channelId: string, messageId: string) =>
    post<{ ok: boolean }>(`/api/channels/${encodeURIComponent(channelId)}/read`, { messageId }),
  workspaceAgents: (workspaceId: string) =>
    request<WorkspaceAgent[]>(`/api/servers/${encodeURIComponent(workspaceId)}/agents`),
  createAgent: (workspaceId: string, name: string, role: string) =>
    post<{ id: string }>(`/api/servers/${encodeURIComponent(workspaceId)}/agents`, { name, role }),
  agentHosts: (agentId: string) =>
    request<AgentHost[]>(`/api/agents/${encodeURIComponent(agentId)}/hosts`),
  authorizeAgentHost: (agentId: string, hostId: string, priority: number) =>
    post<{ hostId: string; priority: number }>(`/api/agents/${encodeURIComponent(agentId)}/hosts`, { hostId, priority }),
  personalHosts: () => request<PersonalHost[]>('/api/hosts'),
  registerHost: (machine: string) => post<{ id: string; machine: string; token: string }>('/api/hosts', { machine }),
  rotateHost: (hostId: string) => post<{ id: string; token: string }>(`/api/hosts/${encodeURIComponent(hostId)}/rotate`),
  revokeHost: (hostId: string) => request<{ ok: boolean }>(`/api/hosts/${encodeURIComponent(hostId)}`, { method: 'DELETE' }),
  messages: (channelId: string, threadId?: string) => request<Message[]>(
    `/api/channels/${encodeURIComponent(channelId)}/messages${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ''}`
  ),
  files: (workspaceId: string) => request<WorkspaceFile[]>(`/api/servers/${encodeURIComponent(workspaceId)}/files`),
  createFile: (workspaceId: string, path: string) =>
    post<WorkspaceFile>(`/api/servers/${encodeURIComponent(workspaceId)}/files`, { path }),
  snapshot: (workspaceId: string) => request<{ serverId: string; files: { path: string; content: string }[] }>(
    `/api/servers/${encodeURIComponent(workspaceId)}/files/snapshot`
  ),
  tasks: (channelId: string) => request<TaskPost[]>(`/api/channels/${encodeURIComponent(channelId)}/tasks`),
  taskClaimants: (channelId: string) => request<TaskClaimant[]>(`/api/channels/${encodeURIComponent(channelId)}/tasks/claimants`),
  createTask: (channelId: string, title: string, description: string, intent?: string, parentTaskId?: string) =>
    post<TaskPost>(`/api/channels/${encodeURIComponent(channelId)}/tasks`, { title, description, intent, parentTaskId }),
  claimTask: (channelId: string, taskId: string, agentId: string) =>
    post<TaskPost>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/claim`, { agentId }),
  taskBids: (channelId: string, taskId: string) =>
    request<TaskBid[]>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids`),
  taskBidCandidates: (channelId: string, taskId: string) =>
    request<TaskBidCandidate[]>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids/suggest`),
  requestAgentBid: (channelId: string, taskId: string, agentId: string) =>
    post<{ bid: TaskBid | null }>(
      `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids/suggest`, { agentId }
    ),
  placeBid: (channelId: string, taskId: string, bid: TaskBidInput) =>
    post<TaskBid>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids`, bid),
  approveBid: (channelId: string, taskId: string, bidId: string) =>
    post<TaskPost>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/bids/${encodeURIComponent(bidId)}/approve`),
  resolveTask: (channelId: string, taskId: string, resolution: TaskResolution, result: string) =>
    post<TaskPost>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/resolve`, { resolution, result }),
  taskMetrics: (channelId: string, days: string) => request<TaskCoordinationMetrics>(
    `/api/channels/${encodeURIComponent(channelId)}/tasks/metrics?days=${encodeURIComponent(days)}`
  ),
  taskRuns: (channelId: string, taskId: string) =>
    request<{ runs: TaskRun[] }>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/runs`),
  runTask: (channelId: string, taskId: string, requestId: string) =>
    post<TaskRun>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/runs`, { requestId }),
  cancelTaskRun: (channelId: string, taskId: string, runId: string) =>
    post<TaskRun>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/cancel`),
  agentReputation: (channelId: string) =>
    request<AgentReputation[]>(`/api/channels/${encodeURIComponent(channelId)}/tasks/reputation`),
  taskReputation: (channelId: string, taskId: string) =>
    request<{ canReview: boolean; review: TaskReputationReview | null }>(
      `/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/reputation`
    ),
  reviewTask: (channelId: string, taskId: string, review: TaskReputationInput) =>
    post<TaskReputationReview>(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(taskId)}/reputation`, review),
  knowledge: (serverId: string, channelId?: string) => request<KnowledgeOverview>(
    `/api/servers/${encodeURIComponent(serverId)}/knowledge${channelId ? `?channelId=${encodeURIComponent(channelId)}` : ''}`
  ),
  importCommitReceipt: (serverId: string, receipt: GitHubCommitReceipt) =>
    post<{ sourceId: string; inserted: boolean }>(`/api/servers/${encodeURIComponent(serverId)}/knowledge/commit-receipts`, receipt),
  extractionInputPath: (channelId: string, messageId: string) =>
    `/api/channels/${encodeURIComponent(channelId)}/knowledge/extraction-input?messageId=${encodeURIComponent(messageId)}`,
  extractionInput: (channelId: string, messageId: string) =>
    request<KnowledgeExtractionInput>(api.extractionInputPath(channelId, messageId)),
  importKnowledgeProposal: (proposal: KnowledgeProposalFile) =>
    post<{ inserted: number }>(`/api/channels/${encodeURIComponent(proposal.channelId)}/knowledge/proposals`, proposal),
  knowledgeReviews: (serverId: string) =>
    request<KnowledgeReviewCandidate[]>(`/api/servers/${encodeURIComponent(serverId)}/knowledge/reviews`),
  decideKnowledgeReview: (serverId: string, edgeId: string, review: KnowledgeReview) =>
    post<{ id: string }>(`/api/servers/${encodeURIComponent(serverId)}/knowledge/reviews/${encodeURIComponent(edgeId)}`, review),
  memory: (id: string, scope: MemoryScope, q: string, targetId?: string) => {
    const query = new URLSearchParams({ scope, q });
    if (targetId) query.set('targetId', targetId);
    return request<MemoryNote[]>(`/api/servers/${encodeURIComponent(id)}/memory?${query}`);
  },
  memoryAgents: (id: string) => request<TaskClaimant[]>(`/api/servers/${encodeURIComponent(id)}/memory/agents`),
  saveMemory: (id: string, scope: MemoryScope, body: string, targetId?: string) =>
    post<MemoryNote>(`/api/servers/${encodeURIComponent(id)}/memory`, { scope, body, targetId }),
  joinVoice: (channelId: string, signal: AbortSignal) =>
    request<VoiceJoin>(`/api/channels/${encodeURIComponent(channelId)}/voice/join`, { method: 'POST', signal }),
  voiceSettings: (serverId: string) => request<VoiceSettings>(`/api/servers/${encodeURIComponent(serverId)}/voice`),
  setVoiceHost: (serverId: string, hostId: string | null) =>
    request<{ hostId: string | null }>(`/api/servers/${encodeURIComponent(serverId)}/voice`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hostId }),
    }),
  signOut: () => post<{ ok: boolean }>('/auth/logout')
};
