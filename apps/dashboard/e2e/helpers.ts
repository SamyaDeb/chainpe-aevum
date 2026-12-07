import { expect, type Page } from '@playwright/test';

/** SIWE against the mock API: the in-memory wallet signs, /auth/verify sets the mock session. */
export async function signIn(page: Page, path = '/') {
  await page.goto(path);
  const button = page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true });
  await expect(button).toBeVisible();
  await button.click();
  await expect(page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('approvals-bell')).toBeVisible();
}

/** Spec §4: no horizontal scroll at any width. */
export async function expectNoHorizontalScroll(page: Page) {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll, `page is ${scroll}px wide in a ${client}px viewport`).toBeLessThanOrEqual(client);
}

export const mockRecord = (page: Page) =>
  page.evaluate(() => {
    const m = (window as unknown as { __chainpeMock: { record: unknown; sessions: Array<{ sessionKey: string }> } })
      .__chainpeMock;
    return JSON.parse(JSON.stringify({ record: m.record, sessions: m.sessions.map((s) => s.sessionKey) })) as {
      record: {
        signedMessages: string[];
        signedTypedData: Array<{
          address: string;
          typedData: { primaryType: string; domain: Record<string, unknown>; message: Record<string, unknown> };
        }>;
        sentTxs: Array<{ to: string; data: string }>;
      };
      sessions: string[];
    };
  });
