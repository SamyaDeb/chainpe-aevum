/** Screens 7, 9, 12: reputation (counted vs not, reasons in words, owner respond), risk, network. */
import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll, mockRecord, signIn } from './helpers.ts';

test('reputation: counted vs not counted with the reason in words; owner responds (appendResponse)', async ({
  page,
}) => {
  await signIn(page, '/agents/7/reputation');
  await expect(page.getByRole('heading', { level: 1, name: /Reputation · Atlas Research Agent/ })).toBeVisible();
  await expect(page.getByTestId('rejected-summary')).toContainText('more than 30 days after the job ended');
  const notCounted = page.locator('[data-testid="feedback-item"][data-counted="false"]');
  await expect(notCounted).toHaveCount(2);
  await expect(notCounted.first().getByTestId('rejection-reason')).toContainText(/^not counted: /);
  await expect(page.locator('[data-testid="feedback-item"][data-counted="true"]').first()).toContainText('counted ✓');
  await expect(page.getByRole('list', { name: 'Provider responses' })).toHaveCount(1);
  await expectNoHorizontalScroll(page);

  await page.getByLabel('Filter feedback').selectOption('false');
  await expect(page.locator('[data-testid="feedback-item"]')).toHaveCount(2);
  await page.getByLabel('Filter feedback').selectOption('all');

  await page.locator('[data-testid="feedback-item"]').first().getByRole('button', { name: 'Respond' }).click();
  const d = page.getByRole('dialog', { name: /Respond to feedback/ });
  await d.getByLabel('Response').fill('Thanks, we shipped a fix.');
  await d.getByRole('button', { name: 'Store and send appendResponse' }).click();
  await expect(d.getByTestId('tx-progress')).toHaveAttribute('data-step', 'confirmed', { timeout: 15_000 });
  expect((await mockRecord(page)).record.sentTxs.at(-1)!.data.slice(0, 10)).toBe('0xc2349ab2'); // appendResponse
});

test('reputation: public visitors see no Respond button', async ({ page }) => {
  await page.goto('/agents/7/reputation');
  await expect(page.locator('[data-testid="feedback-item"]').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Respond' })).toHaveCount(0);
});

test('risk: lazy graph coloured by band, flagged pairs, cycles as sentences', async ({ page }, info) => {
  await page.goto('/agents/33/risk');
  await expect(page.getByRole('heading', { level: 1, name: /Risk · Echo Data/ })).toBeVisible();
  if (info.project.name === 'mobile-375') {
    await expect(page.getByTestId('counterparty-graph')).toHaveCount(0); // charts simplified < 768 px
    await page.getByRole('button', { name: 'Show graph' }).click();
  }
  await expect(page.getByTestId('counterparty-graph').locator('canvas')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Node colours' })).toContainText('Restricted');
  const pairs = page.getByTestId('flagged-pairs');
  await expect(pairs).toContainText('#33 ↔ #21');
  await expect(pairs).toContainText('RECIPROCAL_FEEDBACK');
  await expect(pairs).toContainText('SAME_CLUSTER');
  const cyc = page.getByTestId('cycles');
  await expect(cyc).toContainText('#33 → #12 → #21 → #33');
  await expect(cyc).toContainText('is on a payment cycle');
  await expectNoHorizontalScroll(page);
});

test('risk: /risk picks one of the owner agents', async ({ page }) => {
  await signIn(page, '/risk');
  await expect(page.getByLabel('Your agent')).toBeVisible();
  await page.getByLabel('Your agent').selectOption('7');
  await expect(page.getByRole('heading', { level: 1, name: /Risk · Atlas Research Agent/ })).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test('network: contracts with explorer links + verification, erc8004Canonical, health, add to wallet', async ({
  page,
}) => {
  await page.goto('/network');
  await expect(page.getByRole('heading', { level: 1, name: 'Network' })).toBeVisible();
  const t = page.getByTestId('contracts');
  await expect(t.locator('tr[data-contract]')).toHaveCount(8);
  await expect(t.locator('tr[data-contract="serviceRegistry"]')).toHaveAttribute('data-verified', 'true');
  await expect(t.locator('tr[data-contract="trustScoreRegistry"]')).toHaveAttribute('data-verified', 'false');
  await expect(t.locator('tr[data-contract="trustScoreRegistry"]')).toContainText('not recorded');
  await expect(t.getByRole('link', { name: /explorer/ }).first()).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.getByText('erc8004Canonical:')).toContainText('false');
  await expect(page.getByTestId('health')).toContainText('ok · indexer');
  await expect(page.getByTestId('health')).toContainText('ok · relayer');
  await expect(page.getByTestId('add-to-wallet')).toBeEnabled();
  await page.getByTestId('add-to-wallet').click();
  await expect(page.getByText(/Network sent to your wallet|is in your wallet/).first()).toBeVisible();
  await expectNoHorizontalScroll(page);
});
