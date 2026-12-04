import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { testDatabaseUrl } from './e2e/database';

const databaseUrl = testDatabaseUrl();

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  forbidOnly: Boolean(process.env.CI),
  workers: 1,
  use: {
    baseURL: 'http://localhost:5173',
    ...devices['Desktop Chrome'],
  },
  webServer: [
    {
      command: 'pnpm --filter @swarmroom/server db:migrate && pnpm --filter @swarmroom/server start',
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: {
        DATABASE_URL: databaseUrl,
        TEST_DATABASE_URL: databaseUrl,
        NODE_ENV: 'test',
        PORT: '3000',
        HTTP_RATE_LIMIT_PER_MINUTE: '1000',
        GITHUB_CALLBACK_URL: 'http://localhost:5173/auth/github/callback',
      },
      url: 'http://127.0.0.1:3000/health',
    },
    {
      command: 'pnpm exec vite dev --mode browser-test',
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      url: 'http://localhost:5173',
    },
  ],
});
