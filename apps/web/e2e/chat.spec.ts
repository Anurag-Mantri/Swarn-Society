import { initSchema } from '@swarmroom/protocol';
import type { WebSocketRoute } from '@playwright/test';
import { expect, test, write } from './fixtures';

test('authenticates chat, refreshes validated messages, and keeps the selected channel on reconnect', async ({ signIn }) => {
  const { page } = await signIn('chat-member');
  const workspace = await write<{ id: string }>(page.request, '/api/servers', { name: 'Team' });
  const create = (name: string) => write<{ id: string }>(page.request, `/api/servers/${workspace.id}/channels`, { name });
  const first = await create('alpha');
  await create('beta');
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket('**/ws', socket => {
    sockets.push(socket);
    socket.connectToServer();
  });
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText('Chat connected');
  await page.getByRole('button', { name: /alpha/ }).click();
  const main = page.getByRole('region', { name: 'alpha' });
  await main.getByRole('textbox', { name: 'Message' }).fill('Root message');
  await main.getByRole('button', { name: 'Send' }).click();
  await expect(main.getByText('Root message')).toBeVisible();
  await main.getByRole('button', { name: 'Thread' }).click();
  const thread = page.getByRole('region', { name: 'Thread' });
  await thread.getByRole('textbox', { name: 'Message' }).fill('Reply');
  await thread.getByRole('button', { name: 'Send' }).click();
  await expect(thread.getByText('Reply', { exact: true })).toBeVisible();

  const pendingUrls: string[] = [];
  const history = `**/channels/${first.id}/messages`;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(history, async route => {
    pendingUrls.push(route.request().url());
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  const socket = sockets.at(-1)!;
  socket.send(JSON.stringify({ t: 'msg', channelId: first.id }));
  socket.send(JSON.stringify({ t: 'msg', id: first.id, channelId: first.id, text: 'refresh' }));
  await expect.poll(() => pendingUrls.length).toBe(1);
  await page.getByRole('button', { name: /beta/ }).click();
  release();
  await page.unrouteAll({ behavior: 'wait' });
  await expect(page.getByRole('region', { name: 'beta' })).toBeVisible();
  await expect(page.getByText('Root message')).toHaveCount(0);

  await socket.close({ code: 1001 });
  await expect.poll(() => sockets.length).toBe(2);
  await expect(page.getByRole('status')).toHaveText('Chat connected');
  await expect(page.getByRole('region', { name: 'beta' })).toBeVisible();
});

test('receives an authenticated init frame through the browser origin', async ({ signIn }) => {
  const { page } = await signIn('handshake-member');
  const workspace = await write<{ id: string }>(page.request, '/api/servers', { name: 'Handshake' });
  const channel = await write<{ id: string }>(page.request, `/api/servers/${workspace.id}/channels`, { name: 'private-room' });
  const firstFrame = page.waitForEvent('websocket', socket => new URL(socket.url()).pathname === '/ws')
    .then(socket => Promise.race([
      socket.waitForEvent('framereceived').then(frame => frame.payload.toString()),
      socket.waitForEvent('close').then(() => { throw new Error('Chat socket closed before initialization.'); }),
    ]));
  await page.goto('/');
  const init = initSchema.parse(JSON.parse(await firstFrame));
  expect(init.channels).toContainEqual(expect.objectContaining({ id: channel.id, serverId: workspace.id }));
});
