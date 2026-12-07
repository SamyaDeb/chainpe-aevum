import { expect, test } from '@playwright/test';
import { signIn } from './helpers.ts';

test('chain gate: wallet on another chain disables writes until it switches back to 44005', async ({ page }) => {
  await signIn(page, '/policies');
  await expect(page.getByRole('button', { name: 'Deposit' })).toBeEnabled();

  await page.evaluate(() =>
    (window as unknown as { __chainpeMock: { setWalletChain: (id: number) => void } }).__chainpeMock.setWalletChain(1),
  );
  const gate = page.getByTestId('chain-gate');
  await expect(gate).toContainText('Your wallet is on chain 1. Switch to QDay Aevum Testnet (44005)');
  await expect(page.getByRole('button', { name: 'Deposit' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'New session' })).toBeEnabled(); // the wizard opens, but cannot sign
  await expect(page.getByRole('button', { name: 'Freeze all' })).toBeDisabled();

  await gate.getByRole('button', { name: 'Switch network' }).click();
  await expect(gate).toBeHidden();
  await expect(page.getByRole('button', { name: 'Deposit' })).toBeEnabled();
});

test('vault deposit: approve + deposit, each confirmed (3/3), balance only changes after confirmation', async ({
  page,
}) => {
  await signIn(page, '/policies');
  await expect(page.getByTestId('vault-balance')).toContainText('7.250000 tUSD8');
  await page.getByRole('button', { name: 'Deposit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Deposit tUSD8 into the vault' });
  await dialog.getByLabel('Amount').fill('1.5');
  await dialog.getByRole('button', { name: 'Approve and deposit' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Deposit to vault: confirmed (3/3)' })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByTestId('vault-balance')).toContainText('8.750000 tUSD8');
});

test('withdrawing more than the vault holds is refused by the contract and explained', async ({ page }) => {
  await signIn(page, '/policies');
  await page.getByRole('button', { name: 'Withdraw' }).click();
  const dialog = page.getByRole('dialog', { name: 'Withdraw tUSD8 from the vault' });
  await dialog.getByLabel('Amount').fill('5');
  const withdraw = dialog.getByRole('button', { name: 'Withdraw' });
  await expect(withdraw).toBeEnabled();
  // The input caps at the indexed balance; this checks the revert path with a balance the chain no longer has. One step: a refetch
  // between the change and the click would show the new balance and disable the button.
  await withdraw.evaluate((b: HTMLButtonElement) => {
    (window as unknown as { __chainpeMock: { balance: bigint } }).__chainpeMock.balance = 1n;
    b.click();
  });
  await expect(page.getByTestId('toast').filter({ hasText: 'Withdraw from vault failed' })).toContainText(
    '[InsufficientBalance]',
  );
});
