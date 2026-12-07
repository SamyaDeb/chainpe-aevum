import { describe, expect, it } from 'vitest';
import { BEGIN, END, renderTable, replaceSection, type DeploymentJson } from '../docs-addresses.ts';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const d: DeploymentJson = {
  network: 'aevum-testnet',
  chainId: 44005,
  deployedAtBlock: 100,
  deployer: A(1),
  token: { address: A(2), symbol: 'tUSD8', decimals: 6 },
  contracts: {
    paymentPolicy: { address: A(9) },
    identityRegistry: { proxy: A(3), implementation: A(4) },
    serviceRegistry: { address: A(5) },
  },
  erc8004Bootstrap: { address: A(6), contract: 'HardhatMinimalUUPS' },
  roles: { scorer: [A(7)], pauser: [] },
  verified: { identityRegistry: 'https://x.test/address/' + A(3) + '#code' },
};

describe('docs-addresses', () => {
  it('renders every contract from the file in a fixed order, with proxy, verification and explorer links', () => {
    const t = renderTable(d, 'https://x.test/');
    const rows = t.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Contract'));
    expect(rows.map((r) => r.split(' | ')[0])).toEqual([
      '| ERC-8004 IdentityRegistry',
      '| ServiceRegistry',
      '| PaymentPolicy',
      '| ERC-8004 bootstrap (HardhatMinimalUUPS)',
      '| Payment token tUSD8 (6 decimals, not ours)',
    ]);
    expect(rows[0]).toContain(`[\`${A(3)}\`](https://x.test/address/${A(3)})`);
    expect(rows[0]).toContain(`implementation [\`${A(4)}\`]`);
    expect(rows[0]).toContain('[verified](https://x.test/address/');
    expect(rows[1]).toContain('not verified');
    expect(t).toContain(`Roles: scorer [\`${A(7)}\`]`);
    expect(t).not.toContain('pauser');
    expect(t.startsWith(BEGIN) && t.endsWith(END)).toBe(true);
  });

  it('roles line in a fixed order (admin, pauser, arbiter, scorer); admin is a single address', () => {
    const t = renderTable(
      { ...d, roles: { scorer: [A(7)], arbiter: [A(11)], admin: A(1), pauser: [A(10)], other: [A(12)] } },
      'https://x.test',
    );
    const line = t.split('\n').find((l) => l.startsWith('Roles: '))!;
    expect(line).toBe(
      `Roles: admin [\`${A(1)}\`](https://x.test/address/${A(1)}); pauser [\`${A(10)}\`](https://x.test/address/${A(10)}); ` +
        `arbiter [\`${A(11)}\`](https://x.test/address/${A(11)}); scorer [\`${A(7)}\`](https://x.test/address/${A(7)}); ` +
        `other [\`${A(12)}\`](https://x.test/address/${A(12)}).`,
    );
  });

  it('an external identity registry is marked as not ours', () => {
    const t = renderTable(
      { ...d, contracts: { identityRegistry: { proxy: A(3), implementation: A(4), external: true } } },
      'https://x.test',
    );
    expect(t).toContain('deployed by the tUSD8 deployer, not ours; proxy; implementation');
    expect(renderTable(d, 'https://x.test')).not.toContain('not ours; proxy');
  });

  it('retired contracts render as a history line under the table', () => {
    const t = renderTable(
      {
        ...d,
        history: [
          { label: 'v1', retiredAt: '2026-12-06T10:00:00.000Z', contracts: { serviceRegistry: { address: A(20) } } },
        ],
      },
      'https://x.test',
    );
    expect(t).toContain(
      `**v1 (retired)**: ServiceRegistry [\`${A(20)}\`](https://x.test/address/${A(20)}). Exits on these stay open`,
    );
    expect(t.endsWith(END)).toBe(true);
  });

  it('replaces the section body the first time, then only the marked block (idempotent)', () => {
    const readme = '# R\n\n## Testnet addresses\n\nNot deployed yet.\n\n## Layout\n\nkeep\n';
    const once = replaceSection(readme, renderTable(d, 'https://x.test'));
    expect(once).not.toContain('Not deployed yet');
    expect(once).toContain('<!-- addresses:end -->\n\n## Layout\n\nkeep\n');
    expect(replaceSection(once, renderTable(d, 'https://x.test'))).toBe(once);
  });

  it('refuses a contract without an address and a README without the section', () => {
    expect(() => renderTable({ ...d, contracts: { x: {} } }, 'https://x.test')).toThrow(/no address/);
    expect(() => replaceSection('# R\n', 't')).toThrow(/no "## Testnet addresses"/);
  });
});
