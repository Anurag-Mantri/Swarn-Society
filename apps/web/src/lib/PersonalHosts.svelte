<script lang="ts">
  import { onMount } from 'svelte';
  import type { PersonalHost } from '@swarmroom/protocol';
  import { api } from './api';

  let { onChange }: { onChange: () => void } = $props();
  let hosts = $state<PersonalHost[]>([]);
  let machine = $state('');
  let issued = $state<{ token: string } | null>(null);
  let busy = $state(false);
  let error = $state('');
  let confirmRevoke = $state<string | null>(null);

  async function refresh() { hosts = await api.personalHosts(); }

  async function update(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await action();
      await refresh();
      onChange();
    } catch (problem) {
      error = problem instanceof Error ? problem.message : 'Could not update your hosts.';
    } finally {
      busy = false;
    }
  }

  function register(event: SubmitEvent) {
    event.preventDefault();
    return update(async () => {
      issued = await api.registerHost(machine);
      machine = '';
    });
  }

  function rotate(host: PersonalHost) {
    return update(async () => { issued = await api.rotateHost(host.id); });
  }

  function revoke(host: PersonalHost) {
    return update(async () => {
      await api.revokeHost(host.id);
      confirmRevoke = null;
      issued = null;
    });
  }

  const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  onMount(() => {
    void refresh().catch((problem: unknown) => {
      error = problem instanceof Error ? problem.message : 'Could not load your hosts.';
    });
  });
</script>

<section aria-label="Your hosts">
  <h2>Your hosts</h2>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if issued}
    <div class="token">
      <p>On this host, run <code>pnpm --filter @swarmroom/daemon token set</code> and enter this token.</p>
      <label for="issued-host-token">New host token</label>
      <input id="issued-host-token" value={issued.token} readonly autocomplete="off" />
      <button type="button" onclick={() => { issued = null; }}>Hide token</button>
    </div>
  {/if}
  <form onsubmit={register}>
    <label for="new-host-machine">Machine name</label>
    <input id="new-host-machine" bind:value={machine} maxlength="100" required />
    <button type="submit" disabled={busy || !machine.trim()}>Register host</button>
  </form>
  {#each hosts as host (host.id)}
    <article>
      <strong>{host.machine}</strong> <span>· {host.status}</span>
      {#if host.lastSeenAt}
        <span>· Last seen <time datetime={host.lastSeenAt}>{time.format(new Date(host.lastSeenAt))}</time></span>
      {/if}
      {#if host.status !== 'revoked'}
        <div class="actions">
          <button type="button" onclick={() => rotate(host)} disabled={busy}>Rotate token</button>
          {#if confirmRevoke === host.id}
            <button type="button" onclick={() => revoke(host)} disabled={busy}>Confirm revoke</button>
            <button type="button" onclick={() => { confirmRevoke = null; }}>Cancel</button>
          {:else}
            <button type="button" onclick={() => { confirmRevoke = host.id; }} disabled={busy}>Revoke host</button>
          {/if}
        </div>
      {/if}
    </article>
  {/each}
  <button type="button" onclick={() => update(async () => undefined)} disabled={busy}>Refresh hosts</button>
</section>

<style>
  h2 { font-size: 1.05rem; margin: 0 0 .75rem; }
  article { border-block-start: 1px solid var(--line); padding: .65rem 0; }
  article span { color: var(--muted); }
  form, .actions { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; margin: .65rem 0; }
  .token { margin: .65rem 0; padding: .65rem; background: var(--nav); }
  .token p { margin-top: 0; }
  input { max-width: 100%; }
</style>
