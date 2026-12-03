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

test('stops incomplete audit downloads on errors, cancellation and navigation', async ({ signIn }) => {
  const { page } = await signIn('audit-errors');
  const { id } = await write<Identified>(page.request, '/api/servers', { name: 'Exports' });
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (String(input).includes('/audit/export')) init?.signal?.addEventListener('abort', () => {
        document.body.dataset.aborted = String(Number(document.body.dataset.aborted ?? 0) + 1);
      }, { once: true });
      return fetch(input, init);
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Access', exact: true }).click();
  const start = page.getByRole('button', { name: 'Download audit JSON' });
  const path = '**/audit/export?*';
  const event = { id: 'task.posted:' + id, at: new Date().toISOString(), action: 'task.posted', subjectId: id, actorId: null, channelId: null };
  let downloads = 0;
  page.on('download', () => { downloads++; });
  for (const [payload, error] of [
    [{ serverId: id, events: [false], nextCursor: null }, 'unexpected response'],
    [{ serverId: '00000000-0000-4000-8000-000000000001', events: [], nextCursor: null }, 'another workspace'],
    [{ serverId: id, events: [event], nextCursor: 'repeat' }, 'could not complete'],
    [{ error: 'Audit unavailable' }, 'Audit unavailable'],
  ] as const) {
    await page.route(path, route => route.fulfill({ status: 'error' in payload ? 503 : 200, json: payload }));
    await start.click();
    await expect(page.getByRole('alert')).toContainText(error);
    await page.unroute(path);
  }
  for (const action of ['Cancel export', 'Chat']) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(path, async route => { await gate; await route.abort(); });
    const requested = page.waitForRequest(request => request.url().includes('/audit/export'));
    await start.click();
    await requested;
    await page.getByRole('button', { name: action, exact: true }).click();
    await expect(page.locator('body')).toHaveAttribute('data-aborted', action === 'Chat' ? '2' : '1');
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
  expect(downloads).toBe(0);
});
