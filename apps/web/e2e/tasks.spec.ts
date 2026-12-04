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

test('submits bids and shows a conflict when another tab already approved a bid', async ({ signIn }) => {
  const { page } = await signIn('bid-author');
  const { base, tasks } = await taskWorkspace(page);
  await write(page.request, base + '/agents', { name: 'planner' });
  await write(page.request, tasks, { title: 'Prepare release notes' });
  await page.goto('/');
  await page.getByRole('button', { name: 'View bids' }).click();
  for (const agent of ['reviewer', 'planner']) {
    await page.getByLabel('Your agent').selectOption({ label: agent });
    await page.getByLabel('Work plan').fill(`Check changes for ${agent}`);
    await page.getByLabel('Deliverable').fill('Release notes');
    await page.getByRole('button', { name: 'Submit bid' }).click();
    await expect(page.getByRole('button', { name: 'Approve ' + agent })).toBeVisible();
  }
  const stale = await page.context().newPage();
  await stale.goto('/');
  await stale.getByRole('button', { name: 'View bids' }).click();
  const losing = stale.getByRole('button', { name: 'Approve planner' });
  await expect(losing).toBeEnabled();
  await page.getByRole('button', { name: 'Approve reviewer' }).click();
  await expect(page.getByText('Claimed by reviewer')).toBeVisible();
  const conflict = stale.waitForResponse(response => response.url().endsWith('/approve'));
  await losing.click();
  expect((await conflict).status()).toBe(409);
  await expect(stale.getByRole('alert')).toBeVisible();
  await stale.reload();
  await expect(stale.getByText('Claimed by reviewer')).toBeVisible();
});

test('persists completed and cancelled states through a reload', async ({ signIn }) => {
  const { page } = await signIn('task-resolution');
  const { tasks } = await taskWorkspace(page);
  await write(page.request, tasks, { title: 'Finish the review' });
  await write(page.request, tasks, { title: 'Stop the draft' });
  await page.goto('/');
  const finished = page.getByRole('listitem').filter({ hasText: 'Finish the review' });
  await finished.getByRole('button', { name: 'Claim task' }).click();
  await finished.getByRole('button', { name: 'Complete task' }).click();
  await finished.getByLabel('Result (optional)').fill('Review delivered');
  await finished.getByRole('button', { name: 'Confirm completion' }).click();
  await expect(finished.getByText('Completed', { exact: true })).toBeVisible();
  const cancelled = page.getByRole('listitem').filter({ hasText: 'Stop the draft' });
  await cancelled.getByRole('button', { name: 'Cancel task' }).click();
  await cancelled.getByLabel('Cancellation reason (optional)').fill('Scope changed');
  await cancelled.getByRole('button', { name: 'Confirm cancellation' }).click();
  await expect(cancelled.getByText('Cancelled', { exact: true })).toBeVisible();
  await page.reload();
  await expect(finished.getByText('Completed', { exact: true })).toBeVisible();
  await expect(finished.getByText('Review delivered')).toBeVisible();
  await expect(cancelled.getByText('Cancelled', { exact: true })).toBeVisible();
  await expect(cancelled.getByText('Scope changed')).toBeVisible();
});

test('loads task activity, switches reporting windows and handles invalid counts', async ({ signIn }) => {
  const { page } = await signIn('metrics-reader');
  const { tasks } = await taskWorkspace(page);
  await write(page.request, tasks, { title: 'Review metrics' });
  await page.goto('/');
  await page.getByText('Task activity', { exact: true }).click();
  await expect(page.getByText('Mean time to completion')).toBeVisible();
  const changed = page.waitForResponse(response => response.url().endsWith('/metrics?days=7'));
  await page.getByLabel('Window').selectOption('7');
  expect((await (await changed).json()).posted).toBe(1);
  await page.route('**/metrics?days=90', async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), posted: -1 } });
  });
  await page.getByLabel('Window').selectOption('90');
  await expect(page.getByRole('alert')).toContainText('unexpected response');
});

test('delegates subtasks up to the depth limit and handles a stale board', async ({ signIn }) => {
  const { page } = await signIn('task-delegator');
  const { tasks } = await taskWorkspace(page);
  await write(page.request, tasks, { title: 'Level 0' });
  await page.goto('/');
  const item = (depth: number) => page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Level ' + depth, exact: true }) });
  for (let depth = 1; depth <= 3; depth++) {
    await item(depth - 1).getByRole('button', { name: 'Delegate subtask' }).click();
    await page.getByLabel('Task title').fill('Level ' + depth);
    await page.getByRole('button', { name: 'Post subtask' }).click();
    await expect(item(depth)).toContainText(`Subtask of Level ${depth - 1} · Depth ${depth}`);
  }
  await page.reload();
  await expect(item(3)).toContainText('Depth 3');
  await expect(item(3).getByRole('button', { name: 'Delegate subtask' })).toHaveCount(0);
  await page.route('**' + tasks, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const data = await response.json();
    for (const task of data) if (task.delegationDepth === 3) task.delegationDepth = 2;
    await route.fulfill({ json: data });
  });
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await item(3).getByRole('button', { name: 'Delegate subtask' }).click();
  await page.getByLabel('Task title').fill('Too deep');
  await page.getByRole('button', { name: 'Post subtask' }).click();
  await expect(page.getByRole('alert')).toContainText('delegation depth limit');
});

test('requests an agent bid and requires the author to approve it', async ({ signIn, database }) => {
  const { page } = await signIn('bid-inviter');
  const { tasks, base } = await taskWorkspace(page);
  const agent = await write<{ id: string }>(page.request, base + '/agents', { name: 'delegate' });
  const task = await write<{ id: string }>(page.request, tasks, { title: 'Prepare draft' });
  const bids = tasks + '/' + task.id + '/bids';
  const path = '**' + bids + '/suggest';
  let response: 'invalid' | 'decline' | 'unavailable' | 'propose' = 'invalid';
  await page.route(path, async route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: response === 'invalid' ? [{ id: 'bad' }] : [{ id: agent.id, name: 'delegate', role: 'writer' }] });
    }
    expect(route.request().postDataJSON()).toEqual({ agentId: agent.id });
    if (response === 'unavailable') return route.fulfill({ status: 409, json: { error: 'Agent unavailable.' } });
    if (response !== 'propose') return route.fulfill({ json: response === 'invalid' ? { bid: false } : { bid: null } });
    const bid = await write<{ id: string }>(page.request, bids, { agentId: agent.id, plan: 'Draft', deliverable: 'Notes' });
    await database.query("update task_bids set source = 'agent' where id = $1", [bid.id]);
    return route.fulfill({ json: { bid: { ...bid, source: 'agent' } } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'View bids' }).click();
  await expect(page.getByRole('alert')).toContainText('unexpected response');
  response = 'decline';
  await page.reload();
  await page.getByRole('button', { name: 'View bids' }).click();
  await page.getByLabel('Agent to invite').selectOption(agent.id);
  const request = page.getByRole('button', { name: 'Request agent bid' });
  await request.click();
  await expect(page.getByText('The agent declined to bid.')).toBeVisible();
  response = 'invalid';
  await request.click();
  await expect(page.getByRole('alert')).toContainText('unexpected response');
  response = 'unavailable';
  await request.click();
  await expect(page.getByRole('alert')).toContainText('Agent unavailable');
  response = 'propose';
  await request.click();
  await expect(page.getByText('Agent-generated bid')).toBeVisible();
  await page.getByRole('button', { name: 'Approve delegate' }).click();
  await expect(page.getByText('Claimed by delegate')).toBeVisible();
});

test('retries run starts, polls outcomes and ignores a late poll after stopping', async ({ signIn }) => {
  const { page, id: requestedBy } = await signIn('run-owner');
  const { tasks } = await taskWorkspace(page);
  await write(page.request, tasks, { title: 'Execute review' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Claim task' }).click();
  const path = '**/tasks/*/runs';
  const base = { id: requestedBy, requestedBy, startedAt: new Date().toISOString(), finishedAt: null, error: null, output: null };
  const running = { ...base, status: 'running' };
  const cancelled = { ...running, status: 'cancelled', finishedAt: base.startedAt };
  let list: unknown[] = [];
  const ids: string[] = [];
  let late = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(path, async route => {
    if (route.request().method() === 'POST') {
      ids.push(route.request().postDataJSON().requestId);
      if (ids.length === 1) return route.abort('connectionreset');
      return route.fulfill({ json: running });
    }
    if (late) {
      await gate;
      return route.fulfill({ json: { runs: [running] } });
    }
    return route.fulfill({ json: { runs: list } });
  });
  await page.route(path + '/*/cancel', route => route.fulfill({ json: cancelled }));
  await page.getByText('Agent runs', { exact: true }).click();
  const start = page.getByRole('button', { name: 'Run assigned agent' });
  await start.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await start.click();
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  late = true;
  await page.waitForRequest(r => r.method() === 'GET' && r.url().endsWith('/runs'));
  await page.getByRole('button', { name: 'Stop agent run' }).click();
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
  const delivered = page.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith('/runs'));
  late = false;
  release();
  await delivered;
  await expect(start).toBeVisible();
  list = [{ ...base, status: 'failed', finishedAt: base.startedAt, error: 'Host failed.' }];
  await start.click();
  await expect(page.getByText('Host failed.')).toBeVisible();
  list = [{ ...base, status: 'succeeded', finishedAt: base.startedAt, output: 'Draft from the host' }];
  await start.click();
  await page.getByRole('button', { name: 'Use output as completion draft' }).click();
  await expect(page.getByLabel('Result (optional)')).toHaveValue('Draft from the host');
  list = [{ ...base, status: 'succeeded', output: null }];
  const summary = page.getByText('Agent runs', { exact: true });
  await summary.click();
  await summary.click();
  await expect(page.getByRole('alert')).toContainText('unexpected response');
});
