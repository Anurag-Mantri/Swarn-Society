import { expect, test, write } from './fixtures';

test('shows provenance by channel and recovers from malformed knowledge responses', async ({ signIn }) => {
  const { page } = await signIn('knowledge-reader');
  const { id } = await write<{ id: string }>(page.request, '/api/servers', { name: 'Knowledge workspace' });
  const channels = `/api/servers/${id}/channels`;
  const queue = await write<{ id: string }>(page.request, channels, { name: 'queue', kind: 'task' });
  const empty = await write<{ id: string }>(page.request, channels, { name: 'empty' });
  const task = await write<{ id: string }>(page.request, `/api/channels/${queue.id}/tasks`, { title: 'Review changes' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Knowledge' }).click();
  const panel = page.getByRole('region', { name: 'Workspace knowledge' });
  await panel.getByLabel('Sources').selectOption(queue.id);
  await panel.locator('summary').first().click();
  await expect(panel.locator('details[open] code').first()).toHaveText(task.id);
  await panel.getByLabel('Sources').selectOption(empty.id);
  await expect(panel.getByText('No accepted relationships in the latest sources.')).toBeVisible();
  const path = `**/knowledge?channelId=${queue.id}`;
  for (const field of ['sources', 'edges']) {
    await page.route(path, async route => {
      const response = await route.fetch();
      const data = await response.json();
      Object.assign(data[field][0], field === 'sources' ? { occurredAt: 'invalid' } : { confidence: 'high' });
      await route.fulfill({ json: data });
    });
    await panel.getByLabel('Sources').selectOption(queue.id);
    await expect(panel.getByRole('alert')).toContainText('unexpected response');
    await page.unroute(path);
    await panel.getByLabel('Sources').selectOption(empty.id);
    await expect(panel.getByText('No accepted relationships in the latest sources.')).toBeVisible();
  }
});
