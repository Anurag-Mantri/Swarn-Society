<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { ExtensionCapability, ExtensionManifestRecord, HostExtensionApprovalRecord, PersonalHost } from '@swarmroom/protocol';
  import { api } from '$lib/api';

  let { record }: { record: ExtensionManifestRecord } = $props();
  let hosts = $state<PersonalHost[]>([]);
  let hostId = $state('');
  let loadedHost = $state('');
  let capabilities = $state<ExtensionCapability[]>([]);
  let saved = $state<HostExtensionApprovalRecord | null>(null);
  let loadingHosts = $state(true);
  let loadingApproval = $state(false);
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  let disposed = false;
  let loadRequest: AbortController | undefined;

  function message(problem: unknown, fallback: string) {
    return problem instanceof Error ? problem.message : fallback;
  }

  async function loadHosts() {
    loadingHosts = true;
    error = '';
    try {
      const records = await api.personalHosts();
      if (!disposed) hosts = records.filter((host) => host.status !== 'revoked');
    } catch (problem) {
      if (!disposed) error = message(problem, 'Could not load your hosts.');
    } finally {
      if (!disposed) loadingHosts = false;
    }
  }

  async function loadApproval(id: string) {
    loadRequest?.abort();
    loadedHost = '';
    saved = null;
    capabilities = [];
    error = '';
    notice = '';
    loadingApproval = Boolean(id);
    if (!id) return;

    const controller = new AbortController();
    loadRequest = controller;
    try {
      const approvals = await api.extensionApprovals(id, controller.signal);
      controller.signal.throwIfAborted();
      saved = approvals.find((approval) => approval.manifestId === record.id) ?? null;
      capabilities = [...(saved?.capabilities ?? [])];
      loadedHost = id;
    } catch (problem) {
      if (!controller.signal.aborted) error = message(problem, 'Could not load this host’s approval.');
    } finally {
      if (loadRequest === controller) loadingApproval = false;
    }
  }

  function chooseHost(event: Event & { currentTarget: HTMLSelectElement }) {
    hostId = event.currentTarget.value;
    void loadApproval(hostId);
  }

  async function update(revoke: boolean) {
    if (busy || !hostId || loadedHost !== hostId || (revoke ? !saved : !capabilities.length)) return;
    busy = true;
    error = '';
    notice = '';
    try {
      if (revoke) {
        await api.revokeExtensionApproval(hostId, record.id);
        saved = null;
        capabilities = [];
        notice = 'Host approval revoked.';
      } else {
        saved = await api.approveExtension(hostId, record.id, capabilities);
        capabilities = [...saved.capabilities];
        notice = 'Host approval saved.';
      }
    } catch (problem) {
      error = message(problem, 'Could not update this host’s approval.');
    } finally {
      busy = false;
    }
  }

  onMount(() => { void loadHosts(); });
  onDestroy(() => {
    disposed = true;
    loadRequest?.abort();
  });
</script>

<section aria-label="Host approval">
  <h3>Host approval</h3>
  {#if loadingHosts}
    <p role="status">Loading your hosts…</p>
  {:else if !hosts.length && !error}
    <p>Register a host in Agents to approve this extension.</p>
  {:else if hosts.length}
    <label for="extension-host">Your host</label>
    <select id="extension-host" value={hostId} onchange={chooseHost} disabled={busy}>
      <option value="">Choose a host</option>
      {#each hosts as host (host.id)}<option value={host.id}>{host.machine} ({host.id})</option>{/each}
    </select>
    {#if loadingApproval}<p role="status">Loading approval…</p>{/if}
    {#if hostId && loadedHost === hostId}
      <p>{saved ? 'Approved for this version.' : 'No approval for this version.'}</p>
      <form onsubmit={(event) => { event.preventDefault(); void update(false); }}>
        <fieldset disabled={busy}>
          <legend>Capabilities to approve</legend>
          {#each record.manifest.capabilities as capability (capability)}
            <label><input type="checkbox" bind:group={capabilities} value={capability} /> <code>{capability}</code></label>
          {/each}
        </fieldset>
        <div class="actions">
          <button class="primary" type="submit" disabled={busy || !capabilities.length}>Save host approval</button>
          {#if saved}
            <button type="button" onclick={() => update(true)} disabled={busy}>Revoke host approval</button>
          {/if}
        </div>
      </form>
    {/if}
  {/if}
  {#if error}
    <p role="alert">{error}</p>
    {#if !hosts.length}
      <button type="button" onclick={loadHosts}>Retry host list</button>
    {:else if hostId && loadedHost !== hostId}
      <button type="button" onclick={() => loadApproval(hostId)}>Retry approval</button>
    {/if}
  {/if}
  {#if notice}<p role="status">{notice}</p>{/if}
</section>

<style>
  section { margin: .65rem 0; padding: .85rem; border: 1px solid var(--line); }
  h3 { margin: 0 0 .55rem; font-size: 1rem; }
  select { max-width: 100%; display: block; margin: .3rem 0; }
  fieldset { display: grid; gap: .3rem; border: 1px solid var(--line); min-width: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .45rem; margin-top: .65rem; }
</style>
