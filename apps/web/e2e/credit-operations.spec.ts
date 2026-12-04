import { expect, test, write } from './fixtures';
type Identified = { id: string };
test('reuses the original credit request after a lost response and refreshes both balances', async ({ signIn }) => {
  const { page } = await signIn('credit-owner');
  const { id: serverId } = await write<Identified>(page.request, '/api/servers', { name: 'Credit workspace' });
  const workspace = `/api/servers/${serverId}`;
  const credits = `${workspace}/credits`;
  const { id: agentId } = await write<Identified>(page.request, `${workspace}/agents`, { name: 'Credit test agent' });
  const { id: hostId } = await write<Identified>(page.request, '/api/hosts', { machine: 'Credit test host' });

  await page.goto('/');
  await page.getByRole('button', { name: 'Credits', exact: true }).click();
  await page.getByLabel('Known accounts').selectOption(agentId);
  await page.getByRole('button', { name: 'View ledger' }).click();
  await expect(page.getByText('0 credits', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Issue credits' }).click();

  const captured: unknown[] = [];
  await page.route(`**${credits}`, async (route) => {
    captured.push(route.request().postDataJSON());
    const response = await route.fetch();
    if (captured.length === 1) {
      expect(response.status()).toBe(201);
      await route.abort('connectionreset');
    } else {
      expect(response.status()).toBe(200);
      await route.fulfill({ response });
    }
  });
  const issuance = page.getByRole('form', { name: 'Issue credits' });
  await issuance.getByLabel('Amount').fill('20');
  await issuance.getByLabel('Reason').fill('Retry fixture');
  await issuance.getByRole('button', { name: 'Record credit entry' }).click();
  await expect(issuance.getByRole('alert')).toContainText('The server did not confirm this entry.');
  await issuance.getByRole('button', { name: 'Retry credit entry' }).click();
  await expect(page.getByText('20 credits', { exact: true })).toBeVisible();
  expect(captured).toHaveLength(2);
  expect(captured[1]).toEqual(captured[0]);
  await page.unroute(`**${credits}`);

  await page.getByRole('button', { name: 'Transfer credits' }).click();
  const transfer = page.getByRole('form', { name: 'Transfer credits' });
  await transfer.getByLabel('Destination type').selectOption('host');
  await transfer.getByLabel('Destination account ID').fill(hostId);
  await transfer.getByLabel('Amount').fill('7');
  await transfer.getByLabel('Reason').fill('Host allocation fixture');
  await transfer.getByRole('button', { name: 'Record credit entry' }).click();
  await expect(page.getByText('13 credits', { exact: true })).toBeVisible();
  await page.getByLabel('Account type').selectOption('host');
  await page.getByLabel('Known accounts').selectOption(hostId);
  await page.getByRole('button', { name: 'View ledger' }).click();
  await expect(page.getByText('7 credits', { exact: true })).toBeVisible();
});
