import { expect, test, write } from './fixtures';

test('saves and searches scoped memory and rejects malformed notes', async ({ signIn }) => {
  const { page } = await signIn('memory-author');
  const { id } = await write<{ id: string }>(page.request, '/api/servers', { name: 'Memory test' });
  await write(page.request, `/api/servers/${id}/channels`, { name: 'design' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Memory', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Workspace memory' });
  await panel.getByLabel('Scope').selectOption('channel');
  await panel.getByLabel('New note').fill('Deployment checklist');
  await panel.getByRole('button', { name: 'Save note' }).click();
  await expect(panel.getByText('Deployment checklist')).toBeVisible();
  await panel.getByLabel('Search notes').fill('missing');
  await panel.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(panel.getByText('Deployment checklist')).toHaveCount(0);
  await panel.getByLabel('Search notes').fill('checklist');
  await panel.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(panel.getByText('Deployment checklist')).toBeVisible();
  await page.route('**/memory?**', route => route.fulfill({ json: [{ id: 'invalid' }] }));
  await panel.getByLabel('Scope').selectOption('workspace');
  await expect(panel.getByRole('alert')).toContainText('unexpected response');
});
