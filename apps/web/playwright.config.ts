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
      env: { DATABASE_URL: databaseUrl, TEST_DATABASE_URL: databaseUrl, PORT: '3000', NODE_ENV: 'test' },
      url: 'http://127.0.0.1:3000/health',
    },
    {
      command: 'pnpm exec vite dev',
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      url: 'http://localhost:5173',
    },
  ],
});
