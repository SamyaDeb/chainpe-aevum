/** Screens 2 + 3: agent management (setAgentURI, WalletSetFlow, deactivate) and the public identity page. */
import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll, mockRecord, signIn } from './helpers.ts';

test('agents: owned agents table, update metadata → setAgentURI confirmed', async ({ page }) => {
  await signIn(page, '/agents');
  await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible();
  const rows = page.locator('[aria-label^="Agent "]');
  await expect(rows).toHaveCount(2); // agents 3 and 7 belong to the mock owner
  await expectNoHorizontalScroll(page);

  const row7 = page.locator('[aria-label^="Agent 7 "]');
  await row7.getByRole('button', { name: 'Update metadata' }).click();
  const dialog = page.getByRole('dialog', { name: 'Update metadata of agent #7' });
  const json = dialog.getByLabel(/Registration file/);
  await expect(json).toHaveValue(/"name": "Atlas Research Agent"/);
  await json.fill(
    JSON.stringify({
      type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
      name: 'Atlas v2',
      description: 'x',
    }),
  );
  await dialog.getByRole('button', { name: 'Store and send setAgentURI' }).click();
  await expect(dialog.getByTestId('tx-progress')).toHaveAttribute('data-step', 'confirmed', { timeout: 15_000 });
  await expect(dialog.getByTestId('tx-progress')).toContainText('Confirmed (3/3)');
  const { record } = await mockRecord(page);
  expect(record.sentTxs.at(-1)!.data.slice(0, 10)).toBe('0x0af28bd3'); // setAgentURI(uint256,string)
});

test('agents: WalletSetFlow — the wallet signs AgentWalletSet, the owner sends setAgentWallet', async ({ page }) => {
  await signIn(page, '/agents');
  await page.locator('[aria-label^="Agent 7 "]').getByRole('button', { name: 'Set wallet' }).click();
  const dialog = page.getByRole('dialog', { name: 'Set the wallet of agent #7' });
  await expect(dialog.getByLabel('New wallet address')).not.toHaveValue(''); // the connected wallet is proposed
  await dialog.getByRole('button', { name: 'Prepare signature' }).click();
  await expect(dialog.getByText(/Expires in \d/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Sign with the connected wallet' }).click();
  await expect(dialog.getByText('Signature checked')).toBeVisible();
  const signed = (await mockRecord(page)).record.signedTypedData.at(-1)!;
  expect(signed.typedData.primaryType).toBe('AgentWalletSet');
  expect(signed.typedData.domain).toMatchObject({ name: 'ERC8004IdentityRegistry', version: '1', chainId: 44005 });
  expect(signed.typedData.message).toMatchObject({ agentId: '7' });
  await dialog.getByRole('button', { name: 'Send setAgentWallet' }).click();
  await expect(dialog.getByTestId('tx-progress')).toHaveAttribute('data-step', 'confirmed', { timeout: 15_000 });
  await expectNoHorizontalScroll(page);
});

test('agents: deactivate publishes the file with active=false via setAgentURI', async ({ page }) => {
  await signIn(page, '/agents');
  await page.locator('[aria-label^="Agent 3 "]').getByRole('button', { name: 'Deactivate' }).click();
  const dialog = page.getByRole('dialog', { name: 'Deactivate agent #3' });
  await expect(dialog.getByLabel(/Registration file/)).toHaveValue(/"active": false/);
  await dialog.getByRole('button', { name: 'Deactivate (setAgentURI)' }).click();
  await expect(dialog.getByTestId('tx-progress')).toHaveAttribute('data-step', 'confirmed', { timeout: 15_000 });
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('[aria-label^="Agent 3 "]').getByText('inactive')).toBeVisible();
});

test('agents: signed out asks to sign in', async ({ page }) => {
  await page.goto('/agents');
  await expect(page.getByText('Sign in to manage your agents')).toBeVisible();
});

test('identity: checks with tooltips, read-only registration JSON, non-canonical badge, tabs', async ({ page }) => {
  await page.goto('/agents/7');
  await expect(page.getByRole('heading', { level: 1, name: 'Atlas Research Agent' })).toBeVisible();
  await expect(page.getByTestId('non-canonical-badge')).toContainText('registries deployed by ChainPe');
  const checks = page.getByRole('list', { name: 'Identity checks' });
  for (const k of ['registered', 'walletVerified', 'cardValid', 'domainVerified'])
    await expect(checks.locator(`[data-check="${k}"]`)).toHaveAttribute('data-ok', 'true');
  await checks.locator('[data-check="cardValid"]').hover();
  await expect(page.getByRole('tooltip')).toContainText('agent-registration.schema.json');

  const viewer = page.getByTestId('registration-json');
  await viewer.locator('summary').click();
  await expect(viewer.getByLabel('Registration JSON (read-only)')).toContainText('"registrations"');
  await expect(viewer).toContainText('ChainPe document store');

  await page.getByRole('tab', { name: 'Reputation' }).click();
  await expect(page.getByText('Decay-weighted mean')).toBeVisible();
  await page.getByRole('tab', { name: 'Payments' }).click();
  await expect(page.getByRole('list', { name: 'Recent payments' })).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test('identity: data: URI decoded locally; external URI only linked; missing wallet shown', async ({ page }) => {
  await page.goto('/agents/3');
  const viewer = page.getByTestId('registration-json');
  await viewer.locator('summary').click();
  await expect(viewer).toContainText('inline data: URI');
  await expect(viewer.getByLabel('Registration JSON (read-only)')).toContainText('"Scout Buyer"');

  await page.goto('/agents/21');
  await expect(page.getByText('not set')).toBeVisible();
  await expect(page.locator('[data-check="walletVerified"]')).toHaveAttribute('data-ok', 'false');
  const v21 = page.getByTestId('registration-json');
  await v21.locator('summary').click();
  await expect(v21).toContainText('does not fetch third-party URLs');
  await page.getByRole('tab', { name: 'Reputation' }).click();
  await expect(page.getByText('chainpe reputation give <requestId> <0-100>')).toBeVisible(); // empty state with the CLI command
});
