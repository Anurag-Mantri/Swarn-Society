import type { ExtensionManifest } from '@swarmroom/protocol';
import { expect, test, write } from './fixtures';

const manifest = {
  slug: 'blender-review',
  name: 'Blender review',
  version: '1.0.0',
  protocolVersion: 1,
  operatingSystems: ['linux'],
  capabilities: ['resource.read', 'snapshot.create'],
  resources: [{ type: 'blend-project', extensions: ['.blend'] }],
  snapshotFormat: 'metadata-json',
} satisfies ExtensionManifest;

test('reviews and registers a manifest and shows the immutable version to members', async ({ signIn }) => {
  const { page: owner } = await signIn('extension-owner');
  const member = await signIn('extension-reader');
  const { id } = await write<{ id: string }>(owner.request, '/api/servers', { name: 'Extension registry' });
  await write(owner.request, `/api/servers/${id}/members`, { userId: member.id });

  await owner.setViewportSize({ width: 390, height: 844 });
  await owner.goto('/');
  await owner.getByRole('button', { name: 'Extensions', exact: true }).click();
  const registry = owner.getByRole('region', { name: 'Workspace extensions' });
  await expect(registry.getByText('No extension versions have been registered.')).toBeVisible();
  await registry.getByText('Register a manifest', { exact: true }).click();
  const picker = registry.getByLabel('Manifest JSON file');
  await picker.setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{ invalid') });
  await expect(registry.getByRole('alert')).toContainText('valid JSON');
  const upload = { name: 'blender.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(manifest)) };
  await picker.setInputFiles(upload);
  const preview = registry.getByRole('region', { name: 'Manifest preview' });
  await expect(preview.getByText('snapshot.create', { exact: true })).toBeVisible();
  await expect(preview.getByText('.blend', { exact: true })).toBeVisible();
  await registry.getByRole('button', { name: 'Register version' }).click();
  await expect(registry.getByText('Registered Blender review version 1.0.0.')).toBeVisible();
  await registry.getByText('Blender review', { exact: true }).click();
  await expect(registry.getByText('Manifest ID', { exact: true })).toBeVisible();
  expect(await owner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await member.page.goto('/');
  await member.page.getByRole('button', { name: 'Extensions', exact: true }).click();
  const catalogue = member.page.getByRole('region', { name: 'Workspace extensions' });
  await expect(catalogue.getByText('Blender review', { exact: true })).toBeVisible();
  await expect(catalogue.getByText('Register a manifest', { exact: true })).toHaveCount(0);
  await picker.setInputFiles(upload);
  await registry.getByRole('button', { name: 'Register version' }).click();
  await expect(registry.getByRole('alert')).toContainText('already registered');
});

test('a host owner approves a subset for one manifest version and can revoke it', async ({ signIn }) => {
  const { page: owner } = await signIn('manifest-owner');
  const member = await signIn('extension-host-owner');
  const { id: serverId } = await write<{ id: string }>(owner.request, '/api/servers', { name: 'Extension consent' });
  const workspace = `/api/servers/${serverId}`;
  await write(owner.request, `${workspace}/members`, { userId: member.id });
  const v1 = await write<{ id: string }>(owner.request, `${workspace}/extensions`, manifest);
  await write(owner.request, `${workspace}/extensions`, { ...manifest, version: '2.0.0' });
  await write(owner.request, '/api/hosts', { machine: 'Someone else’s host' });
  const { id: hostId } = await write<{ id: string }>(member.page.request, '/api/hosts', { machine: 'My Blender host' });

  const { page } = member;
  await page.goto('/');
  await page.getByRole('button', { name: 'Extensions', exact: true }).click();
  const registry = page.getByRole('region', { name: 'Workspace extensions' });
  const version = (number: string) => registry.getByRole('listitem').filter({ hasText: `Blender review v${number}` });
  const panel = registry.getByRole('region', { name: 'Host approval' });
  async function open(versionName: string) {
    const row = version(versionName);
    await row.getByText(`v${versionName}`, { exact: true }).click();
    await row.getByRole('button', { name: 'Manage host approval' }).click();
    await panel.getByLabel('Your host').selectOption(hostId);
  }

  await open('1.0.0');
  await expect(panel.getByRole('option', { name: /Someone else’s host/ })).toHaveCount(0);
  await expect(panel.getByText('No approval for this version.')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Save host approval' })).toBeDisabled();
  await panel.getByRole('checkbox', { name: 'resource.read', exact: true }).check();
  await panel.getByRole('button', { name: 'Save host approval' }).click();
  await expect(panel.getByText('Host approval saved.')).toBeVisible();
  const approval = await page.request.get(`/api/hosts/${hostId}/extensions`);
  expect(await approval.json()).toMatchObject([{ manifestId: v1.id, capabilities: ['resource.read'] }]);

  await open('2.0.0');
  await expect(panel.getByText('No approval for this version.')).toBeVisible();
  await version('1.0.0').getByRole('button', { name: 'Manage host approval' }).click();
  await panel.getByLabel('Your host').selectOption(hostId);
  await expect(panel.getByRole('checkbox', { name: 'resource.read', exact: true })).toBeChecked();
  await expect(panel.getByRole('checkbox', { name: 'snapshot.create', exact: true })).not.toBeChecked();
  await panel.getByRole('button', { name: 'Revoke host approval' }).click();
  await expect(panel.getByText('Host approval revoked.')).toBeVisible();
  expect(await (await page.request.get(`/api/hosts/${hostId}/extensions`)).json()).toEqual([]);
});
