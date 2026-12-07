import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));
const eslint = new ESLint({ cwd: root });

async function lint(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((m) => m.ruleId ?? 'fatal');
}

const BAD = [
  'export const a = parseFloat("1.5");',
  'export const a = Number("1500000");',
  'export const a = Number.parseFloat("1.5");',
  'export const a = Number.parseInt("15", 10);',
  'export const a = ["1"].map(parseFloat);',
  'const s = "1"; export const a = +s;',
];

describe('eslint money rule', () => {
  it.each(BAD)('rejects %s in a money package', async (code) => {
    expect(await lint(code, 'packages/shared/src/money.ts')).not.toHaveLength(0);
  });

  it('applies to money-named files outside the money packages', async () => {
    expect(await lint(BAD[1]!, 'apps/dashboard/src/PaymentsTable.tsx')).toContain('no-restricted-syntax');
    expect(await lint(BAD[0]!, 'packages/trust-engine/src/priceBand.ts')).toContain('no-restricted-globals');
  });

  it('allows bigint code in money paths', async () => {
    expect(await lint('export const a: bigint = 1_500_000n + BigInt("1");', 'packages/sdk/src/pay.ts')).toEqual([]);
  });

  it('applies to every dashboard source file', async () => {
    for (const code of BAD) {
      expect(await lint(code, 'apps/dashboard/src/screens/Overview.tsx')).not.toHaveLength(0);
      expect(await lint(code, 'apps/dashboard/src/components/ui/Stat.tsx')).not.toHaveLength(0);
    }
    expect(await lint('export const a = BigInt("500000");', 'apps/dashboard/src/lib/view.ts')).toEqual([]);
  });

  it('does not apply outside money paths', async () => {
    expect(await lint('export const score = Number("0.5");', 'services/keeper/src/score.ts')).toEqual([]);
    expect(await lint('export const score = Number("0.5");', 'apps/dashboard/e2e/score.ts')).toEqual([]);
  });
});
