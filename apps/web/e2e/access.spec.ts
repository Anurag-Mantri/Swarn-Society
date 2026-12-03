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

test('keeps channel restrictions scoped to the selected channel and rejects malformed updates', async ({ signIn }) => {
  const { page } = await signIn('channel-admin');
  const workspace = await write<Identified>(page.request, '/api/servers', { name: 'Restriction settings' });
  const base = '/api/servers/' + workspace.id;
  const alpha = await write<Identified>(page.request, base + '/channels', { name: 'alpha' });
  const beta = await write<Identified>(page.request, base + '/channels', { name: 'beta' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Access', exact: true }).click();
  const settings = page.getByRole('region', { name: 'Channel restrictions' });
  const channel = settings.getByLabel('Channel', { exact: true });
  const send = settings.getByRole('checkbox', { name: 'Send messages' });
  await settings.getByLabel('Role to restrict').selectOption({ label: 'Member' });
  await send.check();
  await settings.getByRole('button', { name: 'Save channel restrictions' }).click();
  await expect(page.getByText('Channel restrictions saved.')).toBeVisible();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const path = '**/channels/' + beta.id + '/role-restrictions';
  await page.route(path, async route => { await gate; await route.fulfill({ json: [] }); });
  const pending = page.waitForRequest(r => r.url().endsWith('/' + beta.id + '/role-restrictions'));
  await channel.selectOption(beta.id);
  await pending;
  await channel.selectOption(alpha.id);
  await expect(send).toBeChecked();
  release();
  await page.unrouteAll({ behavior: 'wait' });
  await expect(send).toBeChecked();
  await page.route('**/role-restrictions/*', route => route.fulfill({ json: { denied: 99 } }));
  await settings.getByRole('button', { name: 'Save channel restrictions' }).click();
  await expect(page.getByRole('alert')).toContainText('unexpected response');
});
