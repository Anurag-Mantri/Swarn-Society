import { randomUUID } from 'node:crypto';
import { expect, test, write } from './fixtures';

test('selects and disables a voice host and rejects malformed settings', async ({ signIn, database }) => {
  const { id: ownerId, page } = await signIn('voice-owner');
  const { id } = await write<{ id: string }>(page.request, '/api/servers', { name: 'Voice workspace' });
  await write(page.request, `/api/servers/${id}/channels`, { name: 'standup', kind: 'voice' });
  const host = await database.query<{ id: string }>(
    'insert into hosts (owner_id, machine_label, token_hash) values ($1, $2, $3) returning id', [ownerId, 'Audio host', randomUUID()],
  );
  await page.goto('/');
  await page.getByText('Voice settings', { exact: true }).click();
  await page.getByLabel('Voice host', { exact: true }).selectOption(host.rows[0]!.id);
  const save = page.getByRole('button', { name: 'Save voice host' });
  await save.click();
  await expect(page.getByText('Voice host selected.')).toBeVisible();
  await page.getByLabel('Voice host', { exact: true }).selectOption('');
  await save.click();
  await expect(page.getByText('Voice host disabled.')).toBeVisible();
  await page.route('**/servers/*/voice', route => route.fulfill({ json: { hostId: false } }));
  await save.click();
  await expect(page.getByRole('alert')).toContainText('unexpected response');
  await page.getByRole('button', { name: 'Refresh hosts' }).click();
  await expect(page.getByRole('alert')).toContainText('unexpected response');
});

test('cancels joins, leaves or switches rooms and reports microphone and grant errors', async ({ signIn }) => {
  const { page } = await signIn('voice-listener');
  const { id } = await write<{ id: string }>(page.request, '/api/servers', { name: 'Rooms' });
  for (const name of ['alpha', 'beta']) await write(page.request, `/api/servers/${id}/channels`, { name, kind: 'voice' });
  await page.goto('/');
  await page.getByRole('button', { name: /alpha/ }).click();
  const room = page.getByRole('region', { name: 'Voice call' });
  const join = room.getByRole('button', { name: 'Join voice' });
  const path = '**/voice/join';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const grant = { url: 'wss://voice.example.test', token: 'test.room.grant', canPublish: false };
  await page.route(path, async route => { await gate; await route.fulfill({ json: grant }); });
  const pending = page.waitForRequest(request => request.url().endsWith('/voice/join'));
  await join.click();
  await pending;
  await room.getByRole('button', { name: 'Cancel join' }).click();
  release();
  await page.unrouteAll({ behavior: 'wait' });
  await expect(join).toBeVisible();
  await page.route(path, route => route.fulfill({ json: grant }));
  await join.click();
  await expect(room.getByText('Listen only')).toBeVisible();
  await expect(room.getByRole('button', { name: 'Enable microphone' })).toHaveCount(0);
  await page.evaluate(() => window.addEventListener('mock-room-disconnected', () => {
    document.body.dataset.disconnects = String(Number(document.body.dataset.disconnects ?? 0) + 1);
  }));
  await room.getByRole('button', { name: 'Leave voice' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-disconnects', '1');
  await page.unroute(path);
  await page.route(path, route => route.fulfill({ json: { ...grant, canPublish: true } }));
  await join.click();
  await room.getByRole('button', { name: 'Enable microphone' }).click();
  await expect(room.getByRole('alert')).toContainText('Microphone unavailable');
  await page.getByRole('button', { name: /beta/ }).click();
  await expect(page.locator('body')).toHaveAttribute('data-disconnects', '2');
  await expect(join).toBeVisible();
  await page.unroute(path);
  await page.route(path, route => route.fulfill({ json: { ...grant, token: 'invalid' } }));
  await join.click();
  await expect(room.getByRole('alert')).toContainText('unexpected response');
});
