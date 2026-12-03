import type { WebSocketRoute } from '@playwright/test';
import { expect, test, write } from './fixtures';

test('counts peer roots, caps badges and updates read cursors only for visible chat', async ({ signIn, database }) => {
  const { page, id: reader } = await signIn('unread-reader');
  const workspace = await write<{ id: string }>(page.request, '/api/servers', { name: 'Unread workspace' });
  const channels = '/api/servers/' + workspace.id + '/channels';
  await write(page.request, channels, { name: 'alpha' });
  const inbox = await write<{ id: string }>(page.request, channels, { name: 'inbox' });
  const busy = await write<{ id: string }>(page.request, channels, { name: 'busy' });
  const other = await write<{ id: string }>(page.request, '/api/servers', { name: 'Other workspace' });
  await write(page.request, '/api/servers/' + other.id + '/channels', { name: 'elsewhere' });
  const seed = async (channel: string, author: string, count = 1, thread: string | null = null) =>
    (await database.query<{ id: string }>(`insert into messages(channel_id,author_kind,author_id,body,thread_id)
      select $1,'user',$2,'Unread message ' || n,$4 from generate_series(1,$3::integer) n returning id`,
      [channel, author, count, thread])).rows[0]!.id;
  const root = await seed(inbox.id, 'peer');
  await seed(inbox.id, reader);
  await seed(inbox.id, 'peer', 1, root);
  await seed(busy.id, 'peer', 105);
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket('**/ws', socket => { sockets.push(socket); socket.connectToServer(); });
  // Keep initial navigation from acknowledging whichever channel the server lists first.
  await page.addInitScript(() => Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }));
  await page.goto('/?workspace=' + workspace.id);
  await page.getByRole('button', { name: /alpha/ }).click();
  const badge = (name: string) => page.getByRole('button', { name, exact: true });
  await expect(badge('inbox text, 1 unread message')).toBeVisible();
  await expect(badge('busy text, 99+ unread messages')).toBeVisible();
  const getCursor = async () => (await database.query<{ read_id: string }>(
    'select read_id from channel_read_cursors where channel_id=$1 and user_id=$2', [busy.id, reader])).rows[0]?.read_id;
  await badge('busy text, 99+ unread messages').click();
  const scroll = page.getByRole('region', { name: 'busy' }).locator('.messages');
  await expect(scroll.locator('article').first()).toBeVisible();
  await expect.poll(() => scroll.evaluate(e => e.scrollHeight - e.clientHeight)).toBeGreaterThan(100);
  expect(await getCursor()).toBeUndefined();
  await scroll.evaluate(e => { e.scrollTop = 0; e.dispatchEvent(new Event('scroll')); });
  await page.evaluate(() => { Reflect.deleteProperty(document, 'visibilityState'); document.dispatchEvent(new Event('visibilitychange')); });
  const unread = '**/servers/*/unread';
  await page.route(unread, route => route.fulfill({ json: [{ channelId: busy.id, count: 0 }] }));
  const refreshed = page.waitForResponse(response => response.url().endsWith('/unread'));
  await sockets[0]!.close({ code: 1001 });
  await refreshed;
  await expect(badge('busy text, 99+ unread messages')).toBeVisible();
  expect(await getCursor()).toBeUndefined();
  await page.unroute(unread);
  const readPath = '**/channels/*/read';
  await page.route(readPath, route => route.fulfill({ json: { ok: false } }));
  const ack = page.waitForResponse(response => response.url().endsWith('/read'));
  await scroll.evaluate(e => { e.scrollTop = e.scrollHeight; });
  await ack;
  await page.unroute(readPath);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(getCursor).toBeTruthy();
  await expect(badge('busy text, 99+ unread messages')).toHaveCount(0);
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }));
  await page.getByLabel('Workspace', { exact: true }).selectOption(other.id);
  await expect(page.getByRole('button', { name: /elsewhere/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /inbox/ })).toHaveCount(0);
  await page.getByLabel('Workspace', { exact: true }).selectOption(workspace.id);
  await expect(badge('inbox text, 1 unread message')).toBeVisible();
});
