<script lang="ts">
  import { onMount } from 'svelte';
  import { workspacePermissions, workspaceAccountIdSchema } from '@swarmroom/protocol';
  import type { ChannelRestriction, WorkspaceAccess, WorkspaceMember, WorkspaceRole } from '@swarmroom/protocol';
  import { api } from './api';
  import WorkspaceAuditDownload from './WorkspaceAuditDownload.svelte';
  import PermissionOptions from './PermissionOptions.svelte';

  let { workspaceId, access, canRevoke, onAccessChange }: {
    workspaceId: string; access: WorkspaceAccess; canRevoke: boolean; onAccessChange: () => void;
  } = $props();
  const grants = (mask: number) => (access.permissions & mask) === mask;
  const manageRoles = $derived(grants(workspacePermissions.manageRoles));
  const manageMembers = $derived(grants(workspacePermissions.manageMembers));
  const manageRestrictions = $derived(grants(workspacePermissions.manageRoles | workspacePermissions.manageChannels));
  let roles = $state<WorkspaceRole[]>([]);
  const assignable = $derived(roles.filter(({ name, permissions }) => name !== 'Owner' && grants(permissions)));
  const restrictable = $derived(roles.filter(({ name }) => name !== 'Owner'));
  const defaultRole = $derived(roles.find(({ name }) => name === 'Member'));
  const canGrantDefault = $derived(Boolean(defaultRole && grants(defaultRole.permissions)));
  let members = $state<WorkspaceMember[]>([]);
  let roleName = $state('');
  let roleMask = $state<number>(workspacePermissions.readMessages);
  let memberId = $state('');
  let memberRole = $state('');
  let channelId = $state('');
  let restrictionRole = $state('');
  let restrictions = $state<ChannelRestriction[]>([]);
  let restrictionMask = $state(0);
  let loadedChannel = $state('');
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  let restrictionRevision = 0;

  function message(problem: unknown) {
    return problem instanceof Error ? problem.message : 'Could not update workspace access.';
  }

  async function loadRestrictions() {
    const selected = channelId;
    const revision = ++restrictionRevision;
    loadedChannel = '';
    restrictionMask = 0;
    if (!selected) return;
    try {
      const rows = await api.channelRestrictions(selected);
      if (revision !== restrictionRevision) return;
      restrictions = rows;
      loadedChannel = selected;
      selectRestrictionRole();
    } catch (problem) {
      if (revision === restrictionRevision) error = message(problem);
    }
  }

  function selectRestrictionRole() {
    restrictionMask = restrictions.find(({ roleId }) => roleId === restrictionRole)?.denied ?? 0;
  }

  async function mutate(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = '';
    notice = '';
    try { await action(); }
    catch (problem) { error = message(problem); }
    finally { busy = false; }
  }

  function saveRole(event: SubmitEvent) {
    event.preventDefault();
    return mutate(async () => {
      const role = await api.createRole(workspaceId, roleName, roleMask & access.permissions);
      roles = [...roles, role];
      roleName = '';
      roleMask = workspacePermissions.readMessages;
      notice = 'Role created.';
    });
  }

  function saveMember(event: SubmitEvent) {
    event.preventDefault();
    return mutate(async () => {
      const id = workspaceAccountIdSchema.safeParse(memberId.trim());
      if (!id.success) throw new Error('Enter the teammate’s account ID as a UUID.');
      await api.addWorkspaceMember(workspaceId, id.data, memberRole || undefined);
      members = await api.workspaceMembers(workspaceId);
      memberId = '';
      notice = 'Membership updated.';
    });
  }

  function revokeRole(userId: string, roleId: string) {
    return mutate(async () => {
      await api.revokeMemberRole(workspaceId, userId, roleId);
      members = members.map((member) => member.id === userId
        ? { ...member, roleIds: member.roleIds.filter((id) => id !== roleId) }
        : member);
      notice = 'Role revoked.';
    });
  }

  function saveRestriction(event: SubmitEvent) {
    event.preventDefault();
    if (!restrictionRole || loadedChannel !== channelId) return;
    return mutate(async () => {
      await api.saveChannelRestriction(channelId, restrictionRole, restrictionMask);
      await loadRestrictions();
      notice = 'Channel restrictions saved.';
      onAccessChange();
    });
  }

  onMount(() => {
    void mutate(async () => {
      [roles, members] = await Promise.all([api.workspaceRoles(workspaceId), manageMembers ? api.workspaceMembers(workspaceId) : []]);
      if (manageRestrictions) {
        channelId = access.channels[0]?.id ?? '';
        restrictionRole = restrictable[0]?.id ?? '';
        await loadRestrictions();
      }
    });
  });
</script>

<section class="settings" aria-label="Workspace access settings">
  <h1>Workspace access</h1>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if manageRoles}
    <section aria-label="Roles">
      <h2>Roles</h2>
      {#if roles.length}<ul class="roles">{#each roles as role (role.id)}<li>{role.name}</li>{/each}</ul>{/if}
      <form onsubmit={saveRole}>
        <label for="role-name">New role name</label>
        <input id="role-name" bind:value={roleName} maxlength="100" required />
        <PermissionOptions bind:mask={roleMask} label="Granted permissions" disabled={busy} allowedMask={access.permissions} />
        <button type="submit" disabled={busy || !roleName.trim()}>Create role</button>
      </form>
    </section>
  {/if}
  {#if manageMembers}
    <section aria-label="Members">
      <h2>Members</h2>
      {#if members.length}
        <ul>
          {#each members as member (member.id)}
            <li>
              <strong>{member.handle}</strong>
              {#each member.roleIds as roleId (roleId)}
                {@const role = roles.find((candidate) => candidate.id === roleId)}
                {#if role}
                  <span class="role-grant">
                    {role.name}
                    {#if canRevoke && role.name !== 'Owner'}
                      <button type="button" disabled={busy} aria-label={`Revoke ${role.name} from ${member.handle}`}
                        onclick={() => revokeRole(member.id, roleId)}>Revoke</button>
                    {/if}
                  </span>
                {/if}
              {/each}
            </li>
          {/each}
        </ul>
      {/if}
      <form onsubmit={saveMember}>
        <label for="member-account">Teammate account ID</label>
        <input id="member-account" bind:value={memberId} maxlength="36" required />
        {#if manageRoles}
          <label for="member-role">Role to grant</label>
          <select id="member-role" bind:value={memberRole} disabled={busy}>
            <option value="" disabled={!canGrantDefault}>Default member</option>
            {#each assignable as role (role.id)}<option value={role.id}>{role.name}</option>{/each}
          </select>
        {/if}
        <button type="submit" disabled={busy || !memberId.trim() || (!memberRole && !canGrantDefault)}>Add member or grant role</button>
      </form>
    </section>
  {/if}
  {#if manageRestrictions && access.channels.length && restrictable.length}
    <section aria-label="Channel restrictions">
      <h2>Channel restrictions</h2>
      <form onsubmit={saveRestriction}>
        <label for="restriction-channel">Channel</label>
        <select id="restriction-channel" bind:value={channelId} onchange={loadRestrictions} disabled={busy}>
          {#each access.channels as channel (channel.id)}<option value={channel.id}>{channel.name}</option>{/each}
        </select>
        <label for="restriction-role">Role to restrict</label>
        <select id="restriction-role" bind:value={restrictionRole} onchange={selectRestrictionRole} disabled={busy}>
          {#each restrictable as role (role.id)}<option value={role.id}>{role.name}</option>{/each}
        </select>
        <PermissionOptions bind:mask={restrictionMask} label="Denied in this channel" disabled={busy || loadedChannel !== channelId} channelOnly />
        <button type="submit" disabled={busy || loadedChannel !== channelId}>Save channel restrictions</button>
      </form>
    </section>
  {/if}
  {#if manageRoles && manageMembers}
    <section aria-label="Audit export">
      <h2>Audit export</h2>
      <WorkspaceAuditDownload {workspaceId} />
    </section>
  {/if}
</section>

<style>
  .settings { flex: 1; overflow: auto; padding: 1.25rem; }
  h1 { margin: 0; font-size: 1.25rem; }
  h2 { margin: 0; font-size: 1.05rem; }
  section section { max-width: 38rem; padding-block: 1rem; border-bottom: 1px solid var(--line); }
  ul { margin: .55rem 0; padding-left: 1.2rem; }
  .role-grant { display: inline-flex; align-items: center; gap: .3rem; margin: .12rem .25rem; }
  .roles { display: flex; flex-wrap: wrap; gap: .35rem 1.25rem; }
  form { margin-top: .75rem; display: grid; gap: .45rem; min-width: 0; }
  form button { justify-self: start; }
</style>
