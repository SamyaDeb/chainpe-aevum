/**
 * Playwright against the LOCAL STACK (AC): e2e-stack/server.ts starts anvil + Postgres (docker compose) + indexer + relayer +
 * API and serves the live dashboard build. Needs foundry (anvil, forge build) and Postgres like `npm test`. One worker: the test
 * holds and resumes the shared miner.
 */
import { defineConfig, devices } from '@playwright/test';

const CI = Boolean(process.env.CI);

export default defineConfig({
  testDir: './e2e-stack',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  workers: 1,
  forbidOnly: CI,
  retries: 0,
  reporter: CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report-stack' }]] : 'list',
  use: { baseURL: 'http://127.0.0.1:4175', trace: 'retain-on-failure' },
  projects: [
    {
      name: 'mobile-375',
      use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 812 }, hasTouch: true },
    },
    { name: 'desktop-1440', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
  ],
  webServer: {
    command: 'npx tsx e2e-stack/server.ts',
    url: 'http://127.0.0.1:4175',
    reuseExistingServer: false,
    timeout: 300_000,
    stdout: 'pipe',
  },
});
