/** Screen 5: owner services with the hash-match indicator, publish (metadata upload → publishService), public detail. */
import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll, mockRecord, signIn } from './helpers.ts';

test('services: owner list with hash checks; publish a service → confirmed → listed', async ({ page }) => {
  await signIn(page, '/services');
  await expect(page.getByRole('heading', { level: 1, name: 'Services' })).toBeVisible();
  // agents 3 (scrape) and 7 (research) belong to the mock owner; both documents hash-match in the browser
  await expect(page.getByTestId('hash-match')).toHaveCount(2);
  for (const b of await page.getByTestId('hash-match').all()) await expect(b).toHaveAttribute('data-state', 'match');
  await expectNoHorizontalScroll(page);

  await page.getByRole('button', { name: 'Publish a service' }).click();
  const d = page.getByRole('dialog', { name: 'Publish a service' });
  await d.getByRole('button', { name: 'Store metadata and send publishService' }).click();
  await expect(d.getByText('lower-case letters, digits and dashes (1–64)')).toBeVisible(); // nothing sent while invalid
  await d.getByLabel('Name (slug)').fill('fact-check');
  await d.getByLabel('Category').fill('research');
  await d.getByLabel('Title').fill('Fact check with sources');
  await d.getByLabel('Price').fill('0.25');
  await d.getByLabel('Endpoint').fill('https://agents.example/fact-check');
  await d
    .getByLabel('Input JSON Schema (optional)')
    .fill('{"type":"object","required":["claim"],"properties":{"claim":{"type":"string"}}}');
  await d.getByRole('button', { name: 'Store metadata and send publishService' }).click();
  await expect(d.getByTestId('tx-progress')).toHaveAttribute('data-step', 'confirmed', { timeout: 15_000 });
  const { record } = await mockRecord(page);
  expect(record.sentTxs.at(-1)!.data.slice(0, 10)).toBe('0x4c78775b'); // publishService(uint256,(…))
  await d.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('link', { name: 'fact-check' })).toBeVisible();
  await expect(page.getByTestId('hash-match')).toHaveCount(3);

  await page.getByRole('link', { name: 'fact-check' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Fact check with sources' })).toBeVisible();
  await expect(page.getByTestId('schema-input')).toContainText('claim');
  await expect(page.getByTestId('schema-input')).toContainText('required');
});

test('service detail: schemas read-only, on-chain vs metadata, a tampered document is flagged', async ({ page }) => {
  await page.goto('/agents/7');
  await page.getByRole('list', { name: 'Services' }).getByRole('link', { name: 'research' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Cited research brief' })).toBeVisible();
  await expect(page.getByTestId('hash-match')).toHaveAttribute('data-state', 'match');
  await expect(page.locator('[data-testid="onchain-vs-metadata"] tr[data-field="price"]')).toHaveAttribute(
    'data-differs',
    'false',
  );
  await expect(page.getByTestId('schema-input')).toContainText('query');
  await expect(page.getByTestId('schema-output')).toContainText('citations');
  await expect(page.locator('textarea, input:not([type=hidden])').filter({ hasText: /query/ })).toHaveCount(0); // read-only
  await expectNoHorizontalScroll(page);

  await page.goto('/agents/33');
  await page.getByRole('list', { name: 'Services' }).getByRole('link', { name: 'dataset' }).click();
  await expect(page.getByTestId('hash-match')).toHaveAttribute('data-state', 'mismatch');
  await expect(page.getByText('Do not trust its fields')).toBeVisible();
  await expect(page.getByText('No verified metadata document, so no schemas to show.')).toBeVisible();
});

test('services: signed out asks to sign in', async ({ page }) => {
  await page.goto('/services');
  await expect(page.getByText('Sign in to manage your services')).toBeVisible();
});
