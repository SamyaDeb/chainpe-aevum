import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll, mockRecord, signIn } from './helpers.ts';

test('approve a pending payment: signs the EIP-712 OwnerApproval built by packages/shared', async ({ page }) => {
  await signIn(page, '/approvals');
  await expect(page.getByTestId('approvals-bell')).toContainText('1');
  const card = page.getByTestId('approval-card');
  await expect(card).toContainText('0.5 tUSD8');
  await expect(card).toContainText('Fresh Translator');
  await expect(card).toContainText(/expires in/);
  await expect(card).toContainText('Every payment needs your approval');
  await expectNoHorizontalScroll(page);

  await card.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Approved' })).toBeVisible();
  await expect(page.getByText('Nothing to approve')).toBeVisible();

  const m = await mockRecord(page);
  expect(m.record.signedTypedData).toHaveLength(1);
  const td = m.record.signedTypedData[0]!.typedData;
  expect(td.primaryType).toBe('OwnerApproval');
  expect(td.domain).toMatchObject({ name: 'ChainPePaymentPolicy', version: '1', chainId: 44005 });
  expect(String(td.message.owner).toLowerCase()).toBe(m.record.signedTypedData[0]!.address.toLowerCase());
  expect(m.record.sentTxs).toHaveLength(0); // approving signs, it sends no transaction
});

test('reject cancels the intent without signing', async ({ page }) => {
  await signIn(page, '/approvals');
  await page.getByTestId('approval-card').getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByText('Nothing to approve')).toBeVisible();
  const m = await mockRecord(page);
  expect(m.record.signedTypedData).toHaveLength(0);
});
