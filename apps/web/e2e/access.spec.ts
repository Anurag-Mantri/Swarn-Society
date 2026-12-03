import { workspacePermissions } from '@swarmroom/protocol';
import { expect, test, write } from './fixtures';
type Identified = { id: string };
test('shows delegated administrators the permissions they can grant', async ({ signIn }) => {
  const { page: owner } = await signIn('roles-owner');
  const delegate = await signIn('roles-delegate');
  const teammate = await signIn('roles-teammate');
  const { id: serverId } = await write<Identified>(owner.request, '/api/servers', { name: 'Role scope workspace' });
  const workspace = `/api/servers/${serverId}`;
  const { readMessages, manageRoles, manageMembers, manageAgents } = workspacePermissions;
  const { id: delegateRole } = await write<Identified>(owner.request, `${workspace}/roles`, {
    name: 'Delegate', permissions: readMessages | manageRoles | manageMembers,
  });
  await write(owner.request, `${workspace}/roles`, { name: 'Agents administrator', permissions: manageAgents });
  await write(owner.request, `${workspace}/members`, { userId: delegate.id, roleId: delegateRole });

  const { page } = delegate;
  await page.goto('/');
  await page.getByRole('button', { name: 'Access', exact: true }).click();
  const roles = page.getByRole('region', { name: 'Roles', exact: true });
  await expect(roles.getByText('Agents administrator', { exact: true })).toBeVisible();
  await expect(roles.getByRole('checkbox', { name: 'Manage agents', exact: true })).toHaveCount(0);
  await roles.getByLabel('New role name').fill('Scoped reader');
  await roles.getByRole('button', { name: 'Create role' }).click();
  await expect(roles.getByText('Scoped reader', { exact: true })).toBeVisible();

  const select = page.getByLabel('Role to grant');
  await expect(select.getByRole('option', { name: 'Agents administrator' })).toHaveCount(0);
  await expect(select.getByRole('option', { name: 'Default member' })).toBeDisabled();
  await select.selectOption({ label: 'Scoped reader' });
  await page.getByLabel('Teammate account ID').fill(teammate.id);
  await page.getByRole('button', { name: 'Add member or grant role' }).click();
  await expect(page.getByText('Membership updated.', { exact: true })).toBeVisible();
  await expect(page.getByText('roles-teammate', { exact: true })).toBeVisible();
});
