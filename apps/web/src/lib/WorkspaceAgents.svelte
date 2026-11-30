<script lang="ts">
  import { onMount } from 'svelte';
  import type { WorkspaceAgent } from '@swarmroom/protocol';
  import PersonalHosts from './PersonalHosts.svelte';
  import AgentHostAssignments from './AgentHostAssignments.svelte';
  import { api } from './api';

  let { workspaceId, userId, canManage }: { workspaceId: string; userId: string; canManage: boolean } = $props();
  let agents = $state<WorkspaceAgent[]>([]);
  let selected = $state('');
  let name = $state('');
  let role = $state('');
  let busy = $state(false);
  let error = $state('');
  let revision = 0;

  async function load() {
    const request = ++revision;
    try {
      const result = await api.workspaceAgents(workspaceId);
      if (request === revision) agents = result;
    } catch (problem) {
      if (request === revision) error = problem instanceof Error ? problem.message : 'Could not load agents.';
    }
  }

  async function add(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    error = '';
    busy = true;
    try {
      await api.createAgent(workspaceId, name, role);
      name = '';
      role = '';
      await load();
    } catch (problem) {
      error = problem instanceof Error ? problem.message : 'Could not create the agent.';
    } finally {
      busy = false;
    }
  }

  onMount(() => { void load(); });
</script>

<section class="directory" aria-label="Workspace agents">
  <header>
    <h1>Agents</h1>
    <button type="button" onclick={load}>Refresh agents</button>
  </header>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if canManage}
    <form onsubmit={add}>
      <label for="agent-name">Agent name</label>
      <input id="agent-name" bind:value={name} maxlength="100" required />
      <label for="agent-role">Role (optional)</label>
      <input id="agent-role" bind:value={role} maxlength="100" />
      <button type="submit" disabled={busy || !name.trim()}>Create agent</button>
    </form>
  {/if}
  {#each agents as agent (agent.id)}
    <article>
      <strong>{agent.name}</strong> <span>· {agent.role}</span>
      <p>{agent.connectedHosts === 1 ? '1 connected host' : `${agent.connectedHosts} connected hosts`}</p>
      {#if canManage || agent.ownerId === userId}
        <button type="button" aria-expanded={selected === agent.id}
          onclick={() => { selected = selected === agent.id ? '' : agent.id; }}>
          {selected === agent.id ? 'Hide host assignments' : 'Manage agent hosts'}
        </button>
        {#if selected === agent.id}
          <AgentHostAssignments agentId={agent.id} onChange={load} />
        {/if}
      {/if}
    </article>
  {/each}
  <PersonalHosts onChange={load} />
</section>

<style>
  .directory { flex: 1; overflow: auto; padding: 1.25rem; }
  header, form { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
  header { justify-content: space-between; }
  h1 { margin: 0; font-size: 1.25rem; }
  form { margin: 1rem 0; }
  article { border-block-start: 1px solid var(--line); padding: .75rem 0; }
  p { color: var(--muted); margin: .35rem 0; }
  input { width: min(100%, 12rem); }
  .directory :global(section[aria-label='Your hosts']) { margin-block-start: 1rem; border-block-start: 1px solid var(--line); padding-block-start: .9rem; }
</style>
