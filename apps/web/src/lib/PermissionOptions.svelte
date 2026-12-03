<script lang="ts">
  import { workspacePermissions } from '@swarmroom/protocol';

  let { mask = $bindable(), label, disabled = false, channelOnly = false, allowedMask }: {
    mask: number;
    label: string;
    disabled?: boolean;
    channelOnly?: boolean;
    allowedMask?: number;
  } = $props();

  const { readMessages, sendMessages, invokeAgents, manageChannels, manageAgents, manageMembers, manageRoles } = workspacePermissions;
  const options = [
    { bit: readMessages, name: 'Read messages' },
    { bit: sendMessages, name: 'Send messages' },
    { bit: invokeAgents, name: 'Invoke agents' },
    { bit: manageChannels, name: 'Manage channels' },
    { bit: manageAgents, name: 'Manage agents' },
    { bit: manageMembers, name: 'Manage members' },
    { bit: manageRoles, name: 'Manage roles' },
  ];
  const visible = $derived((channelOnly ? options.slice(0, 3) : options)
    .filter(({ bit }) => allowedMask === undefined || (allowedMask & bit) === bit));
</script>

<fieldset {disabled}>
  <legend>{label}</legend>
  {#each visible as option (option.bit)}
    <label>
      <input type="checkbox" checked={Boolean(mask & option.bit)}
        onchange={(event) => { mask = event.currentTarget.checked ? mask | option.bit : mask & ~option.bit; }} />
      {option.name}
    </label>
  {/each}
</fieldset>

<style>
  fieldset { display: flex; flex-wrap: wrap; gap: .4rem 1rem; border: 1px solid var(--line); min-width: 0; }
  label { display: inline-flex; align-items: center; gap: .25rem; }
</style>
