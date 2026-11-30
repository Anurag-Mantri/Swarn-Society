<script lang="ts">
  import { onDestroy } from 'svelte';
  import { api } from './api';
  import { downloadJson } from './download';

  let { workspaceId }: { workspaceId: string } = $props();
  let controller = $state.raw<AbortController | null>(null);
  let count = $state(0);
  let notice = $state('');
  let error = $state('');

  onDestroy(() => controller?.abort());

  async function exportAudit() {
    if (controller) return;
    const request = new AbortController();
    controller = request;
    const { signal } = request;
    const serverId = workspaceId;
    count = 0;
    notice = '';
    error = '';
    const chunks = [`{"serverId":${JSON.stringify(serverId)},"events":[`];
    const seen = new Set<string>();
    let cursor: string | null = null;

    try {
      do {
        const page = await api.auditPage(serverId, cursor, signal);
        signal.throwIfAborted();
        if (page.nextCursor && (seen.has(page.nextCursor) || !page.events.length)) {
          throw new Error('The server could not complete the audit export. Try again.');
        }
        if (page.nextCursor) seen.add(page.nextCursor);
        if (page.events.length) {
          const entries = JSON.stringify(page.events).slice(1, -1);
          chunks.push(count ? `,${entries}` : entries);
          count += page.events.length;
        }
        cursor = page.nextCursor;
      } while (cursor);

      chunks.push(']}\n');
      downloadJson(`swarmroom-audit-${serverId}.json`, chunks);
      notice = 'Audit export downloaded.';
    } catch (problem) {
      if (!signal.aborted) error = problem instanceof Error ? problem.message : 'Could not download the audit export.';
    } finally {
      if (controller === request) controller = null;
    }
  }
</script>

<p>Download audit metadata for this workspace and channels you can read.</p>
<button type="button" disabled={Boolean(controller)} onclick={exportAudit}>Download audit JSON</button>
{#if controller}
  <button type="button" onclick={() => { controller?.abort(); }}>Cancel export</button>
  <p role="status">Exporting audit records ({count} loaded)…</p>
{:else if notice}
  <p role="status">{notice}</p>
{/if}
{#if error}<p role="alert">{error}</p>{/if}
