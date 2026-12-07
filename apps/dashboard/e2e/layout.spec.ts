import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll, signIn } from './helpers.ts';

const PAYMENT = '/payments';
const SCREENS: Array<[string, RegExp]> = [
  ['/', /Overview/],
  ['/market', /Marketplace/],
  ['/agents/7/trust', /Atlas Research Agent/],
  [PAYMENT, /Payments/],
  ['/policies', /Spending policies/],
  ['/approvals', /Approvals/],
  ['/agents', /^Agents$/],
  ['/agents/7', /Atlas Research Agent/],
  ['/services', /^Services$/],
  ['/agents/7/reputation', /Reputation · Atlas/],
  ['/agents/33/risk', /Risk · Echo Data/],
  ['/risk', /Risk · /],
  ['/network', /^Network$/],
];

test('global chrome: network pill, ERC-8004 banner, CSP, no inline-script violations', async ({ page }) => {
  const violations: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) violations.push(m.text());
  });
  await page.goto('/');
  await expect(page.getByTestId('network-pill')).toContainText('44005');
  await expect(page.getByTestId('erc8004-banner')).toContainText(
    'Identity registries deployed by ChainPe for the testnet',
  );
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toMatch(/connect-src 'self'(;|$)/); // mock mode talks to nothing
  expect(violations).toEqual([]);
});

test('every screen renders without horizontal scroll (signed in)', async ({ page }) => {
  await signIn(page);
  for (const [path, heading] of SCREENS) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expectNoHorizontalScroll(page);
  }
  // transaction details (route /tx/:paymentId), opened from the list
  await page.goto(PAYMENT);
  await page.locator('[aria-label^="Payment 0x"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Payment' })).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test('signed out: public screens work, owner screens ask to sign in', async ({ page }) => {
  await page.goto('/market');
  await expect(page.getByRole('list', { name: 'Services' }).getByRole('listitem').first()).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.goto('/policies');
  await expect(page.getByText('Sign in to manage your policies')).toBeVisible();
});

test('marketplace: "why ranked here" shows the rank factors', async ({ page }) => {
  await page.goto('/market');
  await page.getByRole('button', { name: 'Why ranked here?' }).first().click();
  const pop = page.getByRole('dialog', { name: 'Why ranked here' });
  await expect(pop).toContainText('Trust score');
  await expect(pop).toContainText('0.55');
  await expectNoHorizontalScroll(page);
});
