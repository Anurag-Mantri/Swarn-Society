import { readFile } from 'node:fs/promises';
import { expect, test, write } from './fixtures';

test('exports task context, imports a pending proposal and approves it after review', async ({ signIn }) => {
  const { page } = await signIn('proposal-owner');
  const { id } = await write<{ id: string }>(page.request, '/api/servers', { name: 'Proposal workspace' });
  const channel = await write<{ id: string }>(page.request, `/api/servers/${id}/channels`, { name: 'planning', kind: 'task' });
  const task = await write<{ id: string }>(page.request, `/api/channels/${channel.id}/tasks`, { title: 'Release notes' });
  const excerpt = 'Please update the release notes.';
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await page.getByRole('textbox', { name: 'Message' }).fill(excerpt);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText(excerpt)).toBeVisible();
  await page.getByRole('button', { name: 'Knowledge', exact: true }).click();
  const queue = page.getByRole('region', { name: 'Knowledge review queue' });
  await queue.getByText('Propose task references', { exact: true }).click();
  const select = queue.getByLabel('Source message');
  await expect(select.locator('option')).toHaveCount(2);
  await select.selectOption({ index: 1 });
  const downloaded = page.waitForEvent('download');
  await queue.getByRole('link', { name: 'Download extraction input' }).click();
  const file = await (await downloaded).path();
  const input = JSON.parse(await readFile(file!, 'utf8'));
  expect(input).toEqual({ serverId: id, channelId: channel.id, messageId: expect.any(String), excerpt,
    tasks: [{ id: task.id, title: 'Release notes' }] });
  async function upload(confidence: number) {
    const proposal = { serverId: id, channelId: channel.id, messageId: input.messageId, references: [{ taskId: task.id, confidence }] };
    await queue.getByLabel('Proposal JSON').setInputFiles({
      name: 'proposal.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(proposal)),
    });
    await queue.getByRole('button', { name: 'Import proposals' }).click();
  }
  await upload(100);
  await expect(queue.getByText('Added one relationship to the review queue.')).toBeVisible();
  const accepted = page.locator('li > details > summary').filter({ hasText: 'references task' });
  await expect(accepted).toHaveCount(0);
  await upload(100);
  await expect(queue.getByText('These proposals are already in the workspace.')).toBeVisible();
  await upload(90);
  await expect(queue.getByRole('alert')).toContainText('already exists with different metadata');
  await page.route('**/knowledge/proposals', route => route.fulfill({ json: { inserted: -1 } }));
  await upload(100);
  await expect(queue.getByRole('alert')).toContainText('unexpected response');
  await queue.locator('summary').filter({ hasText: 'references task' }).click();
  const evidence = '**/knowledge/extraction-input?*';
  await page.route(evidence, route => route.fulfill({ json: { excerpt: 42 } }));
  await queue.getByRole('button', { name: 'Read source excerpt' }).click();
  await expect(queue.locator(':scope > [role="alert"]')).toContainText('unexpected response');
  await page.unroute(evidence);
  await queue.getByRole('button', { name: 'Read source excerpt' }).click();
  await expect(queue.locator('blockquote')).toHaveText(excerpt);
  await queue.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(accepted).toBeVisible();
});
