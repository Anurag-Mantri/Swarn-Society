<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { extensionManifestSchema, type ExtensionManifest, type ExtensionManifestRecord } from '@swarmroom/protocol';
  import { api } from '$lib/api';
  import HostExtensionApproval from './HostExtensionApproval.svelte';
  import ManifestDetails from './ManifestDetails.svelte';

  let { workspaceId, canManage }: { workspaceId: string; canManage: boolean } = $props();
  let approvalManifestId = $state<string | null>(null);
  let records = $state<ExtensionManifestRecord[]>([]);
  let manifest = $state<ExtensionManifest | null>(null);
  let selectedFile = $state<HTMLInputElement>();
  let loading = $state(true);
  let reading = $state(false);
  let saving = $state(false);
  let listError = $state('');
  let formError = $state('');
  let notice = $state('');
  let readRevision = 0;
  let disposed = false;
  let request: AbortController | undefined;

  function message(problem: unknown, fallback: string) {
    return problem instanceof Error ? problem.message : fallback;
  }

  async function load() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    loading = true;
    listError = '';
    try {
      const result = await api.extensions(workspaceId, controller.signal);
      controller.signal.throwIfAborted();
      records = result;
    } catch (problem) {
      if (!controller.signal.aborted) listError = message(problem, 'Could not load the extension registry.');
    } finally {
      if (request === controller) loading = false;
    }
  }

  async function readManifest(event: Event & { currentTarget: HTMLInputElement }) {
    const revision = ++readRevision;
    const file = event.currentTarget.files?.[0];
    manifest = null;
    notice = '';
    formError = '';
    reading = Boolean(file);
    if (!file) return;
    try {
      if (file.size > 64 * 1024) throw new Error('Choose a manifest under 64 KB.');
      const contents = await file.text();
      if (revision !== readRevision) return;
      let data: unknown;
      try { data = JSON.parse(contents); }
      catch { throw new Error('The manifest file does not contain valid JSON.'); }
      const parsed = extensionManifestSchema.safeParse(data);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const field = issue?.path.join('.');
        throw new Error(field ? `Check the manifest field "${field}".` : 'Check the manifest format and try again.');
      }
      manifest = parsed.data;
    } catch (problem) {
      if (revision === readRevision) formError = message(problem, 'Could not read the manifest file.');
    } finally {
      if (revision === readRevision) reading = false;
    }
  }

  async function register(event: SubmitEvent) {
    event.preventDefault();
    if (!canManage || !manifest || saving) return;
    saving = true;
    notice = '';
    formError = '';
    try {
      const result = await api.registerExtension(workspaceId, manifest);
      if (disposed) return;
      notice = `Registered ${result.manifest.name} version ${result.version}.`;
      manifest = null;
      if (selectedFile) selectedFile.value = '';
      await load();
    } catch (problem) {
      formError = message(problem, 'Could not register the manifest.');
    } finally {
      saving = false;
    }
  }

  onMount(() => { void load(); });
  onDestroy(() => {
    disposed = true;
    readRevision++;
    request?.abort();
  });
</script>

<section class="registry" aria-label="Workspace extensions">
  <h1>Extensions</h1>
  {#if canManage}
    <details class="upload">
      <summary>Register a manifest</summary>
      <form onsubmit={register}>
        <label for="extension-manifest">Manifest JSON file</label>
        <input id="extension-manifest" bind:this={selectedFile} type="file" accept="application/json,.json"
          onchange={readManifest} disabled={saving} />
        {#if reading}<p role="status">Reading manifest…</p>{/if}
        {#if formError}<p role="alert">{formError}</p>{/if}
        {#if manifest}
          <section aria-label="Manifest preview">
            <h2>{manifest.name}</h2>
            <ManifestDetails {manifest} />
          </section>
        {/if}
        <button class="primary" type="submit" disabled={!manifest || saving}>{saving ? 'Registering…' : 'Register version'}</button>
      </form>
    </details>
  {/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if listError}
    <p role="alert">{listError}</p>
    <button type="button" onclick={load}>Retry registry</button>
  {:else if loading}
    <p role="status">Loading extension versions…</p>
  {:else if records.length}
    <ul class="versions">
      {#each records as record (record.id)}
        <li>
          <details>
            <summary><strong>{record.manifest.name}</strong> <span>v{record.version}</span></summary>
            <ManifestDetails manifest={record.manifest} id={record.id} />
            <button type="button" aria-expanded={approvalManifestId === record.id}
              onclick={() => { approvalManifestId = approvalManifestId === record.id ? null : record.id; }}>
              {approvalManifestId === record.id ? 'Hide host approval' : 'Manage host approval'}
            </button>
            {#if approvalManifestId === record.id}
              <HostExtensionApproval {record} />
            {/if}
          </details>
        </li>
      {/each}
    </ul>
  {:else}
    <p>No extension versions have been registered.</p>
  {/if}
</section>

<style>
  .registry { flex: 1; overflow: auto; padding: 1.25rem; }
  h1 { margin: 0 0 1rem; font-size: 1.25rem; }
  h2 { margin: 0; font-size: 1.05rem; }
  .upload, .versions { max-width: 42rem; }
  .upload { padding-block: .65rem; border-block: 1px solid var(--line); margin-block: 1rem; }
  .upload summary { color: var(--accent); font-weight: 650; }
  form { display: grid; justify-items: start; gap: .55rem; padding-top: .8rem; }
  input { max-width: 100%; min-width: 0; }
  .versions { list-style: none; margin: 0; padding: 0; }
  .versions li { border-bottom: 1px solid var(--line); padding-block: .85rem; }
  summary { overflow-wrap: anywhere; }
  summary span { padding-inline-start: .35rem; color: var(--muted); font-variant-numeric: tabular-nums; }
</style>
