import { randomUUID } from 'node:crypto';
import { expect, test, write } from './fixtures';

test('shows a workspace sign-in link and explains failed sign-in for valid workspace IDs', async ({ page }) => {
  const id = randomUUID();
  await page.goto('/?sso=' + id + '&ssoError=1');
  await expect(page.getByRole('link', { name: 'Sign in with workspace SSO' })).toHaveAttribute('href', '/auth/sso/' + id);
  await expect(page.getByText('Workspace sign-in could not be completed.', { exact: false })).toBeVisible();
  await page.goto('/?sso=invalid&ssoError=1');
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in with workspace SSO' })).toHaveCount(0);
  await expect(page.getByText('Workspace sign-in could not be completed.', { exact: false })).toHaveCount(0);
});

test('opens the requested workspace after sign-in and ignores an invalid workspace parameter', async ({ signIn }) => {
  const { page } = await signIn('workspace-sso-member');
  const first = await write<{ id: string }>(page.request, '/api/servers', { name: 'First' });
  const second = await write<{ id: string }>(page.request, '/api/servers', { name: 'Second' });
  await page.goto('/?workspace=invalid');
  const picker = page.getByLabel('Workspace', { exact: true });
  await expect(picker).toBeVisible();
  const fallback = await picker.inputValue();
  const target = fallback === first.id ? second.id : first.id;
  await page.goto('/?workspace=' + target);
  await expect(picker).toHaveValue(target);
});
