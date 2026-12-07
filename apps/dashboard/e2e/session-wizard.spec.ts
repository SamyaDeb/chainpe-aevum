import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll, mockRecord, signIn } from './helpers.ts';

// a session key address for the test (not a contract; mock mode sends nothing anywhere)
const SESSION_KEY = '0x5e55105e55105e55105e55105e55105e55105e55';

test('create a session: 4 steps, review shows the exact SessionConfig, then createSession confirms (3/3)', async ({
  page,
}) => {
  await signIn(page, '/policies');
  await page.getByRole('button', { name: 'New session' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create a spending session' });

  // 1 agent + key
  await dialog.getByLabel('Paying agent').selectOption('3');
  await dialog.getByLabel('Session key address').fill(SESSION_KEY);
  await dialog.getByRole('button', { name: 'Next' }).click();
  // 2 preset
  await expect(dialog.getByText('minTrustScore 40 · fullTrustScore 80')).toBeVisible();
  await dialog.getByRole('radio', { name: /standard/i }).check();
  await dialog.getByRole('button', { name: 'Next' }).click();
  // 3 limits
  await dialog.getByLabel('Daily cap').fill('2.5');
  await dialog.getByRole('button', { name: 'Next' }).click();
  // 4 allowlists
  await dialog.getByLabel('Allowed recipients (agent ids, optional)').fill('7, 12');
  await dialog.getByRole('button', { name: 'Review' }).click();

  // review: the API-validated config, checked against the decoded calldata
  await expect(dialog.getByTestId('calldata-check')).toContainText('✓ Matches the decoded createSession calldata');
  const table = dialog.getByTestId('session-config');
  await expect(table.locator('tr[data-field="dailyCap"]')).toContainText('2500000');
  await expect(table.locator('tr[data-field="maxPerTx"]')).toContainText('1000000');
  await expect(table.locator('tr[data-field="minTrustScore"]')).toContainText('40');
  await expect(table.locator('tr[data-field="recipientAllowlistOnly"]')).toContainText('true');
  await expect(dialog).toContainText('2 transactions from your wallet: createSession, setRecipients');
  await expectNoHorizontalScroll(page);

  await dialog.getByRole('button', { name: 'Sign and send' }).click();
  // never optimistic: each tx goes pending → confirming → confirmed (3/3)
  await expect(page.getByTestId('toast').filter({ hasText: '2/2 setRecipients: confirmed (3/3)' })).toBeVisible({
    timeout: 20_000,
  });
  await expect(dialog).toBeHidden();

  const m = await mockRecord(page);
  expect(m.record.sentTxs).toHaveLength(2);
  expect(m.sessions.map((s) => s.toLowerCase())).toContain(SESSION_KEY);
  await expect(page.locator('[aria-label^="Session "]').filter({ hasText: /0x5e55/i })).toBeVisible();
});

test('the wizard refuses an invalid key and inconsistent limits', async ({ page }) => {
  await signIn(page, '/policies');
  await page.getByRole('button', { name: 'New session' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create a spending session' });
  await dialog.getByLabel('Session key address').fill('0x1234');
  await expect(dialog.getByText('Not an address.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Next' })).toBeDisabled();
  await dialog.getByLabel('Session key address').fill(SESSION_KEY);
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByLabel('Daily cap').fill('0.5'); // below max per payment (1)
  await expect(dialog.getByRole('button', { name: 'Next' })).toBeDisabled();
  await dialog.getByLabel('Max per payment').fill('0.1234567');
  await expect(dialog.getByText('At most 6 decimals.')).toBeVisible();
});
