import type { Page } from '@playwright/test';
import { expect, test, write } from './fixtures';

async function taskWorkspace(page: Page) {
  const workspace = await write<{ id: string }>(page.request, '/api/servers', { name: 'Task workspace' });
  const base = `/api/servers/${workspace.id}`;
  const channel = await write<{ id: string }>(page.request, base + '/channels', { name: 'queue', kind: 'task' });
  await write(page.request, base + '/agents', { name: 'reviewer' });
  return { base, tasks: `/api/channels/${channel.id}/tasks` };
}

test('posts and claims a task, and rejects malformed board responses', async ({ signIn }) => {
  const { page } = await signIn('task-author');
  const { tasks } = await taskWorkspace(page);
  await page.goto('/');
  const board = page.getByRole('region', { name: 'queue tasks' });
  await board.getByLabel('Task title').fill('Review the release');
  await board.getByRole('button', { name: 'Post task' }).click();
  await board.getByRole('button', { name: 'Claim task' }).click();
  await expect(board.getByText('Claimed by reviewer')).toBeVisible();
  await page.reload();
  await expect(board.getByText('Claimed by reviewer')).toBeVisible();
  for (const path of [tasks, tasks + '/claimants']) {
    await page.route('**' + path, route => route.fulfill({ json: [{ id: 'malformed' }] }));
    await board.getByRole('button', { name: 'Refresh' }).click();
    await expect(board.getByRole('alert')).toContainText('unexpected response');
    await page.unroute('**' + path);
    await page.reload();
    await expect(board.getByText('Claimed by reviewer')).toBeVisible();
  }
});
