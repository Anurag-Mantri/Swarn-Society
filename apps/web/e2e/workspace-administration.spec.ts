import { readFile } from 'node:fs/promises';
import { auditPageSchema, workspacePermissions } from '@swarmroom/protocol';
import { expect, test, write } from './fixtures';

type Identified = { id: string };

test('downloads every visible audit page for a delegate with both audit permissions', async ({ database, signIn }) => {
  const { page: owner } = await signIn('audit-owner');
  const auditor = await signIn('audit-delegate');
  const limited = await signIn('roles-only');
  const { id: serverId } = await write<Identified>(owner.request, '/api/servers', { name: 'Audit workspace' });
  const workspace = `/api/servers/${serverId}`;
  const { id: visible } = await write<Identified>(owner.request, `${workspace}/channels`, { name: 'visible', kind: 'task' });
  const { id: hidden } = await write<Identified>(owner.request, `${workspace}/channels`, { name: 'hidden', kind: 'task' });
  const { readMessages, manageRoles, manageMembers } = workspacePermissions;
  const { id: auditorRole } = await write<Identified>(owner.request, `${workspace}/roles`, {
    name: 'Audit delegate', permissions: readMessages | manageRoles | manageMembers,
  });
  const { id: limitedRole } = await write<Identified>(owner.request, `${workspace}/roles`, {
    name: 'Roles only', permissions: readMessages | manageRoles,
  });
  await write(owner.request, `${workspace}/members`, { userId: auditor.id, roleId: auditorRole });
  await write(owner.request, `${workspace}/members`, { userId: limited.id, roleId: limitedRole });
  await write(owner.request, `/api/channels/${hidden}/role-restrictions/${auditorRole}`, { denied: readMessages }, 'PUT');
  await database.query(
    "insert into task_posts (channel_id, created_by, title, intent) select $1, $2, 'Fixture task content', 'fixture' from generate_series(1,501)",
    [visible, auditor.id],
  );
  await database.query(
    "insert into task_posts (channel_id, created_by, title, intent) values ($1, $2, 'Restricted fixture content', 'fixture')",
    [hidden, auditor.id],
  );

  await limited.page.goto('/');
  await limited.page.getByRole('button', { name: 'Access', exact: true }).click();
  await expect(limited.page.getByRole('heading', { name: 'Workspace access' })).toBeVisible();
  await expect(limited.page.getByRole('button', { name: 'Download audit JSON' })).toHaveCount(0);
  expect((await limited.page.request.get(`${workspace}/audit/export`)).status()).toBe(403);

  const { page } = auditor;
  await page.goto('/');
  await page.getByRole('button', { name: 'Access', exact: true }).click();
  const downloadButton = page.getByRole('button', { name: 'Download audit JSON' });
  const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()]);
  expect(download.suggestedFilename()).toBe(`swarmroom-audit-${serverId}.json`);
  const raw = await readFile(await download.path(), 'utf8');
  const report = auditPageSchema.omit({ nextCursor: true }).parse(JSON.parse(raw));
  expect(report.serverId).toBe(serverId);
  expect(report.events).toHaveLength(501);
  expect(new Set(report.events.map(({ id }) => id)).size).toBe(501);
  expect(new Set(report.events.map(({ channelId }) => channelId))).toEqual(new Set([visible]));
  expect(raw).not.toContain('Fixture task content');
});

test('reuses the original credit request after a lost response and refreshes both balances', async ({ signIn }) => {
  const { page } = await signIn('credit-owner');
  const { id: serverId } = await write<Identified>(page.request, '/api/servers', { name: 'Credit workspace' });
  const workspace = `/api/servers/${serverId}`;
  const credits = `${workspace}/credits`;
  const { id: agentId } = await write<Identified>(page.request, `${workspace}/agents`, { name: 'Credit test agent' });
  const { id: hostId } = await write<Identified>(page.request, '/api/hosts', { machine: 'Credit test host' });

  await page.goto('/');
  await page.getByRole('button', { name: 'Credits', exact: true }).click();
  await page.getByLabel('Known accounts').selectOption(agentId);
  await page.getByRole('button', { name: 'View ledger' }).click();
  await expect(page.getByText('0 credits', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Issue credits' }).click();

  const captured: unknown[] = [];
  await page.route(`**${credits}`, async (route) => {
    captured.push(route.request().postDataJSON());
    const response = await route.fetch();
    if (captured.length === 1) {
      expect(response.status()).toBe(201);
      await route.abort('connectionreset');
    } else {
      expect(response.status()).toBe(200);
      await route.fulfill({ response });
    }
  });
  const issuance = page.getByRole('form', { name: 'Issue credits' });
  await issuance.getByLabel('Amount').fill('20');
  await issuance.getByLabel('Reason').fill('Retry fixture');
  await issuance.getByRole('button', { name: 'Record credit entry' }).click();
  await expect(issuance.getByRole('alert')).toContainText('The server did not confirm this entry.');
  await issuance.getByRole('button', { name: 'Retry credit entry' }).click();
  await expect(page.getByText('20 credits', { exact: true })).toBeVisible();
  expect(captured).toHaveLength(2);
  expect(captured[1]).toEqual(captured[0]);
  await page.unroute(`**${credits}`);

  await page.getByRole('button', { name: 'Transfer credits' }).click();
  const transfer = page.getByRole('form', { name: 'Transfer credits' });
  await transfer.getByLabel('Destination type').selectOption('host');
  await transfer.getByLabel('Destination account ID').fill(hostId);
  await transfer.getByLabel('Amount').fill('7');
  await transfer.getByLabel('Reason').fill('Host allocation fixture');
  await transfer.getByRole('button', { name: 'Record credit entry' }).click();
  await expect(page.getByText('13 credits', { exact: true })).toBeVisible();
  await page.getByLabel('Account type').selectOption('host');
  await page.getByLabel('Known accounts').selectOption(hostId);
  await page.getByRole('button', { name: 'View ledger' }).click();
  await expect(page.getByText('7 credits', { exact: true })).toBeVisible();
});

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

test('an owner revokes a role and the teammate loses the open collaboration connection', async ({ signIn }) => {
  const { page: owner } = await signIn('revocation-owner');
  const teammate = await signIn('revocation-teammate');
  const { id: serverId } = await write<Identified>(owner.request, '/api/servers', { name: 'Revocation workspace' });
  const workspace = `/api/servers/${serverId}`;
  const { id: roleId } = await write<Identified>(owner.request, `${workspace}/roles`, {
    name: 'Editor', permissions: workspacePermissions.readMessages | workspacePermissions.sendMessages,
  });
  await write(owner.request, `${workspace}/members`, { userId: teammate.id, roleId });
  await write(owner.request, `${workspace}/files`, { path: 'example.txt' });
  await write(owner.request, `${workspace}/channels`, { name: 'example', kind: 'text' });

  const { page } = teammate;
  const opening = page.waitForEvent('websocket', { predicate: (socket) => socket.url().endsWith('/collaboration') });
  await page.goto('/');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const collaboration = await opening;
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'example text' })).toBeVisible();
  expect((await page.request.get(`${workspace}/files`)).status()).toBe(200);
  const closed = collaboration.waitForEvent('close');

  await owner.goto('/');
  await owner.getByRole('button', { name: 'Access', exact: true }).click();
  await owner.getByRole('button', { name: 'Revoke Editor from revocation-teammate' }).click();
  await expect(owner.getByText('Role revoked.', { exact: true })).toBeVisible();
  await closed;
  expect((await page.request.get(`${workspace}/files`)).status()).toBe(403);
  await expect(page.getByRole('button', { name: 'example text' })).toHaveCount(0);
  await expect(owner.getByText('revocation-teammate', { exact: true })).toBeVisible();
});
