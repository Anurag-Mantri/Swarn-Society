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
