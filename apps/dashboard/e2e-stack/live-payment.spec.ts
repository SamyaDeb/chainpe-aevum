/**
 * AC against the local stack (e2e-stack/server.ts: anvil + API + indexer + relayer, live dashboard build):
 * a payment's status goes included → confirmed on the Tx details page without a reload, carried by the API's WS hub
 * (indexer finality promotion → NOTIFY chainpe_events → payment.status → TanStack Query invalidation).
 */
import { expect, test } from '@playwright/test';

const CONTROL = 'http://127.0.0.1:4176';

test('payment status included → confirmed on /tx/:id over the WS hub, no reload', async ({ page, request }) => {
  const frames: string[] = [];
  page.on('websocket', (ws) => {
    if (ws.url().endsWith('/v1/ws')) ws.on('framereceived', (f) => frames.push(String(f.payload)));
  });
  const pay = await request.post(`${CONTROL}/pay`);
  expect(pay.ok()).toBe(true);
  const { paymentId } = (await pay.json()) as { paymentId: string };

  // the indexer projects the payment while the miner is held: included, 1 of 3 confirmations
  await expect
    .poll(async () => (await request.get(`/v1/payments/${paymentId}`)).status(), { timeout: 20_000 })
    .toBe(200);
  await page.goto(`/tx/${paymentId}`);
  const confirmed = page.getByRole('list', { name: 'Timeline' }).locator('[data-step="confirmed"]');
  await expect(confirmed).toHaveAttribute('data-state', 'current');
  await expect(confirmed).toContainText('Confirmed (1/3)');
  // subscribed on the real hub before the chain moves
  await expect
    .poll(() => frames.some((f) => f.includes('"subscribed"') && f.includes(paymentId.toLowerCase())))
    .toBe(true);

  await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));
  let navigations = 0;
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) navigations++;
  });
  const t0 = Date.now();
  expect((await request.post(`${CONTROL}/mine`)).ok()).toBe(true); // 2 more blocks → the indexer promotes it

  await expect(confirmed).toHaveAttribute('data-state', 'done', { timeout: 9_000 });
  await expect(confirmed).toContainText('Confirmed (3/3)');
  // carried by the WS event, not the 10 s polling fallback (polling is off while the topic is live)
  expect(frames.some((f) => f.includes('"payment.status"') && f.includes('"confirmed"'))).toBe(true);
  expect(Date.now() - t0).toBeLessThan(9_000);
  expect(navigations).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
});
