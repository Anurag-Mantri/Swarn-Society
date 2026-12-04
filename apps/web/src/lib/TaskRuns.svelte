<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { TaskRun } from '@swarmroom/protocol';
  import { api, ApiError } from './api';

  let { channelId, taskId, canRun, onUseOutput }: {
    channelId: string;
    taskId: string;
    canRun: boolean;
    onUseOutput: (output: string) => void;
  } = $props();

  let runs = $state<TaskRun[]>([]);
  let open = $state(false);
  let loading = $state(false);
  let busy = $state(false);
  let error = $state('');
  let requestId: string | undefined;
  let disposed = false;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const active = $derived(runs.find(({ status }) => status === 'running'));
  const labels = { running: 'Running', succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Stopped' };
  const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });

  function schedule() {
    clearTimeout(timer);
    if (disposed || !open || !active) return;
    timer = setTimeout(() => { void load(); }, 2000);
  }

  async function load() {
    if (loading) return;
    loading = true;
    const current = revision;
    try {
      const result = await api.taskRuns(channelId, taskId);
      if (current === revision) runs = result.runs;
    }
    catch (problem) { if (current === revision) error = problem instanceof Error ? problem.message : 'Could not load task runs.'; }
    finally { loading = false; schedule(); }
  }

  async function update(operation: () => Promise<void>) {
    if (busy) return;
    busy = true;
    revision++;
    error = '';
    clearTimeout(timer);
    try { await operation(); }
    catch (problem) {
      error = problem instanceof Error ? problem.message : 'Could not update the task run.';
      if (problem instanceof ApiError) {
        requestId = undefined;
        await load();
      }
    } finally {
      busy = false;
      schedule();
    }
  }

  function start() {
    return update(async () => {
      requestId ??= crypto.randomUUID();
      const run = await api.runTask(channelId, taskId, requestId);
      requestId = undefined;
      runs = [run, ...runs.filter(({ id }) => id !== run.id)];
    });
  }

  function stop(runId: string) {
    return update(async () => {
      const run = await api.cancelTaskRun(channelId, taskId, runId);
      runs = runs.map((old) => old.id === run.id ? run : old);
    });
  }

  onDestroy(() => { disposed = true; clearTimeout(timer); });
</script>

<details bind:open ontoggle={(event) => { if (event.currentTarget.open) void load(); else clearTimeout(timer); }}>
  <summary>Agent runs</summary>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if canRun}
    {#if active}
      <button type="button" disabled={busy} onclick={() => stop(active.id)}>Stop agent run</button>
    {:else}
      <button type="button" disabled={busy || loading} onclick={start}>Run assigned agent</button>
    {/if}
  {/if}
  {#each runs as run (run.id)}
    <article>
      <p><strong>{labels[run.status]}</strong> · <time datetime={run.startedAt}>{time.format(new Date(run.startedAt))}</time></p>
      {#if run.error}<p>{run.error}</p>{/if}
      {#if run.output}
        <pre>{run.output}</pre>
        {#if canRun && !active}
          <button type="button" onclick={() => onUseOutput(run.output ?? '')}>Use output as completion draft</button>
        {/if}
      {/if}
    </article>
  {/each}
  {#if open && !loading && !runs.length}<p>No agent runs recorded for this task.</p>{/if}
</details>

<style>
  details { margin: .55rem 0; }
  article { margin: .65rem 0; padding: .5rem; border: 1px solid var(--line); }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  button { margin-block: .25rem; }
</style>
