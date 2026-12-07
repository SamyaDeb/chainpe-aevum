/**
 * smoke step 6: the live dashboard on a phone-sized viewport, read-only (no wallet, no sign-in).
 * Every public screen renders against the hosted API, without horizontal scroll and without CSP violations, and is screenshotted.
 * SMOKE_PAYMENT_ID (optional): a payment of this smoke run; its Tx details page must show the transaction hash.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const OUT = process.env.SMOKE_SCREENSHOT_DIR ?? 'test-results/hosted';
mkdirSync(OUT, { recursive: true });

async function noHorizontalScroll(page: Page) {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll, `page is ${scroll}px wide in a ${client}px viewport`).toBeLessThanOrEqual(client);
}

const SCREENS: Array<[string, string, RegExp]> = [
  ['overview', '/', /Let AI agents pay each other/],
  ['market', '/market', /Marketplace/],
  ['network', '/network', /^Network$/],
  ['provider-trust', '/agents/1849/trust', /ChainPe test provider/], // contracts/deployments/team-agents.json
];

for (const [name, path, heading] of SCREENS) {
  test(`${name}: renders live data at 375 px`, async ({ page }) => {
    const csp: string[] = [];
    page.on('console', (m) => {
      if (/Content Security Policy/i.test(m.text())) csp.push(m.text());
    });
    await page.goto(path);
    await expect(page.getByTestId('network-pill')).toContainText('44005');
    await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(heading);
    await page.waitForLoadState('networkidle');
    await noHorizontalScroll(page);
    await page.screenshot({ path: join(OUT, `${name}-375.png`), fullPage: true });
    expect(csp).toEqual([]);
  });
}

test('tx details of this smoke run show its hash', async ({ page }) => {
  const pid = process.env.SMOKE_PAYMENT_ID;
  test.skip(!pid, 'SMOKE_PAYMENT_ID not set');
  await page.goto(`/tx/${pid}`);
  await expect(page.getByText(/0x[0-9a-f]{4,}/i).first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  await noHorizontalScroll(page);
  await page.screenshot({ path: join(OUT, 'tx-details-375.png'), fullPage: true });
});
