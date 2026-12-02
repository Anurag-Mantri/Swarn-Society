import { test as base, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { testDatabaseUrl } from './database';

export { expect } from '@playwright/test';

type SignedIn = { id: string; page: Page };

export const test = base.extend<{
  database: pg.Pool;
  signIn: (handle: string) => Promise<SignedIn>;
}>({
  database: async ({}, use) => {
    const pool = new pg.Pool({ connectionString: testDatabaseUrl() });
    try {
      await use(pool);
    } finally {
      await pool.end();
    }
  },
  signIn: async ({ database, browser, baseURL }, use) => {
    if (!baseURL) throw new Error('Configure a base URL for the browser tests.');
    const userIds: string[] = [];
    const contexts: BrowserContext[] = [];
    try {
      await use(async (handle) => {
        const secret = randomBytes(32).toString('base64url');
        const secretHash = createHash('sha256').update(secret).digest('hex');
        const result = await database.query<{ id: string }>(
          'insert into users (github_id, handle) values ($1, $2) returning id', [randomUUID(), handle],
        );
        const user = result.rows[0];
        if (!user) throw new Error('Could not create a test user.');
        userIds.push(user.id);
        await database.query(
          "insert into sessions (user_id, secret_hash, expires_at) values ($1, $2, now() + interval '1 hour')",
          [user.id, secretHash],
        );
        const context = await browser.newContext({ baseURL });
        contexts.push(context);
        await context.addCookies([{ name: 'session', value: secret, url: baseURL, httpOnly: true }]);
        return { id: user.id, page: await context.newPage() };
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      if (userIds.length) {
        await database.query('delete from task_posts where created_by = any($1::uuid[])', [userIds]);
        await database.query('delete from servers where owner_id = any($1::uuid[])', [userIds]);
        await database.query('delete from hosts where owner_id = any($1::uuid[])', [userIds]);
        await database.query('delete from users where id = any($1::uuid[])', [userIds]);
      }
    }
  },
});

export async function write<T>(request: APIRequestContext, path: string, data: object, method = 'POST'): Promise<T> {
  const response = await request.fetch(path, { method, data });
  if (!response.ok()) throw new Error(`${method} ${path} returned ${response.status()}.`);
  return await response.json() as T;
}
