<script lang="ts">
  import { onMount } from 'svelte';
  import type { AgentHost } from '@swarmroom/protocol';
  import { api } from './api';

  let { agentId, onChange }: { agentId: string; onChange: () => void } = $props();
  let hosts = $state<AgentHost[]>([]);
  let selected = $state('');
  let priority = $state<number | undefined>(100);
  let saving = $state(false);
  let error = $state('');
  let notice = $state('');

  function selectHost() {
    priority = hosts.find(({ id }) => id === selected)?.priority ?? 100;
  }

  async function load() {
    hosts = await api.agentHosts(agentId);
    if (!hosts.some(({ id }) => id === selected)) selected = hosts[0]?.id ?? '';
    selectHost();
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saving || !selected || priority === undefined) return;
    saving = true;
    error = '';
    notice = '';
    try {
      await api.authorizeAgentHost(agentId, selected, priority);
      await load();
      notice = 'Host authorization saved.';
      onChange();
    } catch (problem) {
      error = problem instanceof Error ? problem.message : 'Could not authorize this host.';
    } finally {
      saving = false;
    }
  }

  onMount(() => {
    void load().catch((problem: unknown) => {
      error = problem instanceof Error ? problem.message : 'Could not load eligible hosts.';
    });
  });
</script>

<section aria-label="Agent host assignments">
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if hosts.length}
    <form onsubmit={save}>
      <label for="eligible-host">Eligible host</label>
      <select id="eligible-host" bind:value={selected} onchange={selectHost} disabled={saving}>
        {#each hosts as host (host.id)}
          <option value={host.id}>{host.machine} · {host.ready ? 'Ready' : host.priority === null ? 'Available' : 'Awaiting host'}</option>
        {/each}
      </select>
      <label for="host-priority">Priority</label>
      <input id="host-priority" type="number" min="0" max="10000" step="1" required bind:value={priority} />
      <button type="submit" disabled={saving || !selected || priority === undefined}>Authorize host</button>
    </form>
  {:else if !error}
    <p>Register a host to authorize it for this agent.</p>
  {/if}
</section>

<style>
  form { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; margin: .65rem 0; }
  select, input { max-width: 100%; }
  input { width: 7rem; }
</style>
