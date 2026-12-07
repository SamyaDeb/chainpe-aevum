/**
 * smoke, step 6: the HOSTED dashboard on a phone-sized viewport (375 × 812, touch). No web server: it targets DASHBOARD_URL
 * (e.g. https://aevum.189-72-154-215.sslip.io). Screenshots go to SMOKE_SCREENSHOT_DIR (default test-results/hosted).
 *
 *   DASHBOARD_URL=https://<host> SMOKE_PAYMENT_ID=0x… npx playwright test -c playwright.hosted.config.ts
 */
import { defineConfig, devices } from '@playwright/test';

if (!process.env.DASHBOARD_URL) throw new Error('set DASHBOARD_URL to the hosted dashboard (https://…)');

export default defineConfig({
  testDir: './e2e-hosted',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  retries: 0,
  reporter: 'list',
  use: { baseURL: process.env.DASHBOARD_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'phone-375',
      use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: false },
    },
  ],
});
