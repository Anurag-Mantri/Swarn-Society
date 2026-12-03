import { expect, test, write } from './fixtures';

test('records peer outcomes, prevents self-review and validates reputation responses', async ({ signIn, database }) => {
  const author = await signIn('outcome-author');
  const peer = await signIn('outcome-peer');
  const { page } = author;
  const workspace = await write<{ id: string }>(page.request, '/api/servers', { name: 'Outcomes' });
  const base = `/api/servers/${workspace.id}`;
  const { id } = await write<{ id: string }>(page.request, base + '/channels', { name: 'queue', kind: 'task' });
  for (const owner of [author, peer]) {
    const name = owner === author ? 'Own agent' : 'Peer agent';
    const agent = await database.query<{ id: string }>(
      'insert into agents (server_id, owner_id, name, role) values ($1, $2, $3, $4) returning id',
      [workspace.id, owner.id, name, 'worker'],
    );
    const task = await write<{ id: string }>(page.request, `/api/channels/${id}/tasks`, { title: name + ' work' });
    await database.query(`update task_posts set claimed_at = now(), claimed_by_agent_id = $1,
      resolution = 'done', resolved_at = now(), resolved_by = $2, result = '' where id = $3`, [agent.rows[0]!.id, owner.id, task.id]);
  }
  await page.goto('/');
  const own = page.getByRole('listitem').filter({ hasText: 'Own agent work' });
  await expect(own.getByText('Completed', { exact: true })).toBeVisible();
  await expect(own.getByText('Review task outcome')).toHaveCount(0);
  await expect(own.getByRole('button', { name: 'Save task review' })).toHaveCount(0);
  const item = page.getByRole('listitem').filter({ hasText: 'Peer agent work' });
  const path = '**/tasks/*/reputation';
  await page.route(path, route => route.fulfill({ json: { canReview: 'yes', review: null } }));
  await item.getByText('Review task outcome').click();
  await expect(item.getByRole('alert')).toContainText('unexpected response');
  await page.unroute(path);
  await item.getByRole('button', { name: 'Reload task review' }).click();
  await item.getByLabel('Feedback').selectOption('helpful');
  await item.getByLabel('Test outcome').selectOption('passed');
  await page.route(path, route => route.fulfill({ json: { reviewedAt: false } }));
  await item.getByRole('button', { name: 'Save task review' }).click();
  await expect(item.getByRole('alert')).toContainText('unexpected response');
  await page.unroute(path);
  await item.getByRole('button', { name: 'Save task review' }).click();
  await expect(item.getByText('Task review recorded.')).toBeVisible();
  await page.getByText('Agent performance', { exact: true }).click();
  await expect(page.getByRole('row', { name: /Peer agent/ }).getByRole('cell')).toHaveText(['1','1','0','1','0','0']);
  await page.route('**/tasks/reputation', route => route.fulfill({ json: [{ reviewedTasks: -1 }] }));
  await page.getByRole('button', { name: 'Refresh performance' }).click();
  await expect(page.getByRole('alert')).toContainText('unexpected response');
});
