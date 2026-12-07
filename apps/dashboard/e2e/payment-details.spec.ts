import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll, signIn } from './helpers.ts';

test('payments → transaction details: timeline with hashes and the field-by-field verify result', async ({ page }) => {
  await signIn(page, '/payments');
  await expect(page.getByText('0.500000 tUSD8').first()).toBeVisible();
  await page.locator('[aria-label^="Payment 0x"]').filter({ hasText: 'Released' }).first().click();
  await expect(page).toHaveURL(/\/tx\/0x[0-9a-f]{64}$/);

  const timeline = page.getByRole('list', { name: 'Timeline' });
  await expect(timeline.locator('[data-step="confirmed"]')).toHaveAttribute('data-state', 'done');
  await expect(timeline.locator('[data-step="confirmed"]')).toContainText('Confirmed (3/3)');
  await expect(timeline.locator('[data-step="submitted"]')).toContainText(/0x[0-9a-f]{4}…[0-9a-f]{4}/i);

  await expect(page.getByTestId('verify-match')).toContainText('matches chain ✓');
  for (const f of ['requestId', 'serviceId', 'payer', 'payTo', 'amount', 'status']) {
    await expect(page.locator(`tr[data-field="${f}"]`)).toHaveAttribute('data-ok', 'true');
  }
  await expectNoHorizontalScroll(page);
});

test('an included payment is not shown as done', async ({ page }) => {
  await signIn(page, '/payments');
  await page.locator('[aria-label^="Payment 0x"]').filter({ hasText: 'included' }).first().click();
  const confirmed = page.getByRole('list', { name: 'Timeline' }).locator('[data-step="confirmed"]');
  await expect(confirmed).toHaveAttribute('data-state', 'current');
  await expect(confirmed).toContainText('Confirmed (1/3)');
});

test('CSV export downloads exact decimal amounts', async ({ page }) => {
  await signIn(page, '/payments');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export CSV' }).click(),
  ]);
  const text = await (await download.createReadStream()).toArray();
  const csv = Buffer.concat(text).toString('utf8');
  expect(csv.split('\r\n')[0]).toContain('amount_tusd8');
  expect(csv).toContain(',0.500000,500000,');
});
