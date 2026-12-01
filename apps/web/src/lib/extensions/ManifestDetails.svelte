<script lang="ts">
  import type { ExtensionManifest } from '@swarmroom/protocol';

  let { manifest, id }: { manifest: ExtensionManifest; id?: string } = $props();
  const platform = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };
</script>

<dl>
  <dt>Extension</dt>
  <dd><code>{manifest.slug}</code> version {manifest.version}</dd>
  <dt>Protocol version</dt>
  <dd>{manifest.protocolVersion}</dd>
  <dt>Operating systems</dt>
  <dd>{manifest.operatingSystems.map((system) => platform[system]).join(', ')}</dd>
  <dt>Requested capabilities</dt>
  <dd>
    <ul>{#each manifest.capabilities as capability (capability)}<li><code>{capability}</code></li>{/each}</ul>
  </dd>
  <dt>Resource types</dt>
  <dd>
    <ul>
      {#each manifest.resources as resource (resource.type)}
        <li>{resource.type} <code>{resource.extensions.join(', ')}</code></li>
      {/each}
    </ul>
  </dd>
  {#if manifest.snapshotFormat}
    <dt>Snapshot format</dt>
    <dd>{manifest.snapshotFormat === 'metadata-json' ? 'Metadata JSON' : 'File copy'}</dd>
  {/if}
  {#if id}
    <dt>Manifest ID</dt>
    <dd><code>{id}</code></dd>
  {/if}
</dl>

<style>
  dl { display: grid; grid-template-columns: minmax(0, 11rem) minmax(0, 1fr); gap: .45rem .8rem; margin-block: .75rem; }
  dt { color: var(--muted); }
  dd { margin: 0; overflow-wrap: anywhere; }
  ul { display: grid; gap: .25rem; padding-inline-start: 1.1rem; margin: 0; }
  @media (max-width: 520px) {
    dl { grid-template-columns: minmax(0, 1fr); gap: .25rem; }
    dd { margin-block-end: .55rem; }
  }
</style>
