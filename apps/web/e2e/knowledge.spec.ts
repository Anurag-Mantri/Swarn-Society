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
  await panel.locator('li details summary').first().click();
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

test('reviews queued relationships and reports stale decisions and invalid queue data', async ({ signIn, database }) => {
  const { page } = await signIn('graph-reviewer');
  const { id } = await write<{ id: string }>(page.request, '/api/servers', { name: 'Review queue' });
  const channel = await write<{ id: string }>(page.request, `/api/servers/${id}/channels`, { name: 'tasks', kind: 'task' });
  await write(page.request, `/api/channels/${channel.id}/tasks`, { title: 'Queue evidence' });
  await database.query("update knowledge_edges set confidence = 70 where server_id = $1 and relation in ('authored', 'in_channel')", [id]);
  const stale = await page.context().newPage();
  for (const tab of [page, stale]) {
    await tab.goto('/');
    await tab.getByRole('button', { name: 'Knowledge', exact: true }).click();
    await tab.getByRole('region', { name: 'Knowledge review queue' }).locator('summary').filter({ hasText: 'authored' }).click();
  }
  const queue = page.getByRole('region', { name: 'Knowledge review queue' });
  await queue.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(queue.getByText('Relationship approved.')).toBeVisible();
  const conflict = stale.waitForResponse(response => response.request().method() === 'POST' && response.url().includes('/knowledge/reviews/'));
  await stale.getByRole('button', { name: 'Reject', exact: true }).click();
  expect((await conflict).status()).toBe(409);
  await expect(stale.getByRole('alert')).toContainText('no longer needs a review');
  await queue.locator('summary').filter({ hasText: 'in channel' }).click();
  await queue.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(queue.getByText('Relationship rejected.')).toBeVisible();
  await page.route('**/knowledge/reviews', route => route.fulfill({ json: [{ confidence: 'invalid' }] }));
  await queue.getByRole('button', { name: 'Refresh queue' }).click();
  await expect(queue.getByRole('alert')).toContainText('unexpected response');
});

test('imports a commit receipt and handles replay, conflicts and invalid input', async ({ signIn }) => {
  const { page } = await signIn('receipt-owner');
  const { id } = await write<{ id: string }>(page.request, '/api/servers', { name: 'Receipt workspace' });
  const receipt = {
    serverId: id, repositoryId: '123', branch: `swarmroom/${id}-live`,
    commitSha: 'a'.repeat(40), committedAt: '2026-01-01T00:00:00Z',
  };
  await page.goto('/');
  await page.getByRole('button', { name: 'Knowledge', exact: true }).click();
  const form = page.locator('details').filter({ has: page.getByText('Import GitHub commit receipt', { exact: true }) });
  await form.locator('summary').click();
  async function upload(value: unknown) {
    await form.getByLabel('Receipt JSON').setInputFiles({
      name: 'receipt.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)),
    });
    await form.getByRole('button', { name: 'Import receipt' }).click();
  }
  await upload(receipt);
  await expect(form.getByRole('status')).toHaveText('Commit receipt imported.');
  await upload(receipt);
  await expect(form.getByRole('status')).toHaveText('This commit receipt is already in the workspace.');
  await upload({ ...receipt, committedAt: '2026-02-01T00:00:00Z' });
  await expect(form.getByRole('alert')).toContainText('already exists with different metadata');
  const otherId = '80000000-0000-4000-8000-000000000011';
  await upload({ ...receipt, serverId: otherId, branch: `swarmroom/${otherId}-live` });
  await expect(form.getByRole('alert')).toHaveText('Choose a valid receipt for this workspace.');
  await page.route('**/knowledge/commit-receipts', route => route.fulfill({ json: { sourceId: 'invalid', inserted: 'yes' } }));
  await upload(receipt);
  await expect(form.getByRole('alert')).toContainText('unexpected response');
});
