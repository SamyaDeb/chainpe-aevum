/**
 * live data against the mock WS hub (src/api/mock/live.ts, same protocol as apps/api ws/hub.ts). The same AC against the real
 * stack (anvil + API + indexer + relayer) is e2e-stack/live-payment.spec.ts.
 */
import { expect, test, type Page } from '@playwright/test';
import { expectNoHorizontalScroll } from './helpers.ts';

interface Live {
  topics(): string[];
  log: string[];
  confirmPayment(id: string): void;
  promote(name: string): void;
  drop(refuseMs?: number): void;
}
declare global {
  interface Window {
    __chainpeMock: { live: Live };
    __noReload?: boolean;
  }
}
const topics = (page: Page) => page.evaluate(() => window.__chainpeMock.live.topics());
const hubLog = (page: Page) => page.evaluate(() => [...window.__chainpeMock.live.log]);
const confirmPayment = (page: Page, id: string) =>
  page.evaluate((x) => window.__chainpeMock.live.confirmPayment(x), id);
const promote = (page: Page, name: string) => page.evaluate((x) => window.__chainpeMock.live.promote(x), name);
const drop = (page: Page, refuseMs: number) => page.evaluate((x) => window.__chainpeMock.live.drop(x), refuseMs);

async function openIncludedPayment(page: Page) {
  await page.goto('/payments');
  await page.locator('[aria-label^="Payment 0x"]').filter({ hasText: 'included' }).first().click();
  await expect(page).toHaveURL(/\/tx\/0x[0-9a-f]{64}$/);
  const id = page.url().split('/').pop()!;
  const confirmed = page.getByRole('list', { name: 'Timeline' }).locator('[data-step="confirmed"]');
  await expect(confirmed).toHaveAttribute('data-state', 'current');
  await expect(confirmed).toContainText('Confirmed (1/3)');
  await expect.poll(() => topics(page)).toContain(`payment:${id}`);
  return { id, confirmed };
}

test('AC: a payment goes included → confirmed on the Tx details page over the WS, without a reload', async ({
  page,
}) => {
  const { id, confirmed } = await openIncludedPayment(page);
  await page.evaluate(() => (window.__noReload = true));
  let navigations = 0;
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) navigations++;
  });
  await confirmPayment(page, id);
  // well under the 10 s polling fallback: the event did it
  await expect(confirmed).toHaveAttribute('data-state', 'done', { timeout: 3_000 });
  await expect(confirmed).toContainText('Confirmed (3/3)');
  expect(await page.evaluate(() => window.__noReload)).toBe(true);
  expect(navigations).toBe(0);
  expect(await hubLog(page)).toContain(`payment.status payment:${id}`);
  await expectNoHorizontalScroll(page);
});

test('fallback: with the socket down the page polls every 10 s; it reconnects with backoff', async ({ page }) => {
  const { id, confirmed } = await openIncludedPayment(page);
  await drop(page, 30_000); // socket closed, reconnects refused for 30 s
  await confirmPayment(page, id); // nobody hears the event
  await expect(confirmed).toHaveAttribute('data-state', 'done', { timeout: 13_000 }); // the 10 s poll picks it up
  expect(await hubLog(page)).not.toContain(`payment.status payment:${id}`);
  await drop(page, 0); // the hub accepts again: the client reconnects (backoff ≤ 30 s) and re-subscribes
  await expect.poll(() => topics(page), { timeout: 40_000 }).toContain(`payment:${id}`);
});

test('marketplace re-orders live with a highlight and no layout jump', async ({ page }) => {
  await page.goto('/market');
  const cards = page.getByRole('list', { name: 'Services' }).locator(':scope > li');
  await expect(cards).toHaveCount(5);
  await expect.poll(() => topics(page)).toContain('ranking');
  const last = await cards.last().getAttribute('data-service-id');
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await promote(page, 'translate');
  await expect(cards.first()).toHaveAttribute('data-service-id', last!, { timeout: 3_000 });
  await expect(cards.first()).toHaveAttribute('data-highlight', 'true');
  await expect(page.getByRole('status').filter({ hasText: 'Ranking updated' })).toHaveText(/moved to position 1/);
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(height);
  await expect(cards.first()).not.toHaveAttribute('data-highlight', 'true', { timeout: 3_000 }); // the highlight fades
  await expectNoHorizontalScroll(page);
});
