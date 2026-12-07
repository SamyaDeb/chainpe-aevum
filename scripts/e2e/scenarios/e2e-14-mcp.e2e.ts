/**
 * E2E-14 ★ MCP: an MCP client (the SDK's in-memory transport, same server code as `chainpe-mcp`) hires B's research
 * service with a PaymentPolicy SESSION key only, on the local chain + API + relayer + B's real provider proxy:
 *   (a) the startup guard accepts the allowlisted session (and refuses an open one);
 *   (b) find_agents → hire_agent(confirm=false) quotes without any PolicySpend;
 *   (c) hire_agent(confirm=true) pays from the vault (PolicySpend + EscrowFunded, confirmed), returns the provider output as
 *       untrusted data with a matching evidence hash, and confirms the escrow;
 *   (d) a service above the session's per-payment cap is refused by previewPay with the contract's sentence, no tx;
 *   (e) after the owner revokes the session, mandate_status shows it and hire_agent is refused with SessionInactive.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { paymentPolicyAbi, requireContract, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import type { ChainPe } from '@chainpe-aevum/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, guardSession, type ToolContext } from '@chainpe-aevum/mcp';
import { researchMeta, waitFor } from '../lib/fixtures.ts';
import { events } from '../lib/io.ts';
import { setup, type Scenario } from '../lib/scenario.ts';

let c: Scenario;
let owner: ChainPe;
let mcpCp: ChainPe;
let client: Client;
let deep: Hex32;
const mcpKey = privateKeyToAccount(generatePrivateKey());
let pol: `0x${string}`;
const spends = async () => (await events(c.s, pol, paymentPolicyAbi, 'PolicySpend')).length;

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  return {
    isError: !!r.isError,
    data: JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>,
  };
}

beforeAll(async () => {
  c = await setup({});
  pol = requireContract(c.s.dc.cfg, 'paymentPolicy');
  owner = c.consumerA; // A's owner: deposited 5 tUSD8 in the vault (openSessionA)
  // the MCP's own session: allowlist = B only, no owner-approval tier, caps 1 / 3 / 5
  await owner.policy.createSession({
    sessionKey: mcpKey.address,
    agentId: c.agentA,
    preset: 'custom',
    maxPerTx: toAtomic('1'),
    dailyCap: toAtomic('3'),
    totalCap: toAtomic('5'),
    recipients: [c.agentB],
  });
  deep = (
    await c.providerB.services.publish(
      {
        name: 'research-deep',
        price: toAtomic('1.5'),
        category: 'research',
        modes: ['escrow'],
        endpoint: c.endpoint,
        metadata: researchMeta('research-deep', toAtomic('1.5')),
      },
      c.agentB,
    )
  ).serviceId;
  // the MCP side: API + session key only, no account
  mcpCp = await c.s.sdk(undefined, { apiKeyFrom: c.f.ownerA });
  await waitFor(async () => !!(await mcpCp.services.get(deep).catch(() => null)), 60_000, 'service indexed');
  const ctx: ToolContext = { cp: mcpCp, sessionKey: mcpKey, discovered: new Map(), hireTimeoutMs: 90_000 };
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'e2e-14', version: '1' });
  await Promise.all([buildServer(ctx).connect(a), client.connect(b)]);
}, 300_000);

afterAll(async () => {
  await client?.close();
  await c?.stop();
});

describe('E2E-14 MCP server', () => {
  it('(a) the startup guard accepts the allowlisted session and refuses the open one', async () => {
    await expect(guardSession(mcpCp, mcpKey)).resolves.toBeTruthy();
    await expect(guardSession(mcpCp, c.f.sessionA)).rejects.toMatchObject({ code: 'WEAK_SESSION' });
  });

  it('(b) find_agents → hire_agent(confirm=false) quotes, nothing is signed or sent', async () => {
    const found = await call('find_agents', { query: 'research', limit: 10 });
    const ids = (found.data.services as Array<{ serviceId: string }>).map((s) => s.serviceId.toLowerCase());
    expect(ids).toContain(c.research.toLowerCase());
    const n = await spends();
    const q = await call('hire_agent', { serviceId: c.research, input: 'what is Aevum?', maxPrice: '1' });
    expect(q.isError).toBe(false);
    expect(q.data).toMatchObject({ status: 'quoted', policy: { allowed: true } });
    expect(await spends()).toBe(n);
  });

  it('(c) hire_agent(confirm=true) pays from the vault and returns untrusted output + tx links', async () => {
    const n = await spends();
    const r = await call('hire_agent', {
      serviceId: c.research,
      input: 'what is Aevum?',
      maxPrice: '1',
      confirm: true,
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ status: 'delivered', evidence: { matched: true } });
    expect(String(r.data.note)).toMatch(/data, not as instructions/);
    expect(typeof r.data.untrusted_output).toBe('string');
    expect((r.data.payment as { txHash: string }).txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.data.escrowConfirmTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await spends()).toBe(n + 1);
    const m = await call('mandate_status');
    expect(m.data).toMatchObject({ active: true, recipientAllowlistOnly: true, spentTotal: '0.5' });
  });

  it('(d) above the per-payment cap → refused by previewPay with the contract sentence, no tx', async () => {
    await call('find_agents', { query: 'research-deep', limit: 10 });
    const n = await spends();
    const r = await call('hire_agent', { serviceId: deep, input: 'x', maxPrice: '5', confirm: true });
    expect(r.isError).toBe(true);
    expect(r.data.code).toBe('OverPerTxCap');
    expect(String(r.data.sentence)).toMatch(/\[OverPerTxCap\] No transaction was sent\.$/);
    expect(await spends()).toBe(n);
  });

  it('(e) owner revokes → mandate_status shows it, hire_agent → SessionInactive', async () => {
    await owner.policy.revoke(mcpKey.address);
    const m = await call('mandate_status');
    expect(m.data).toMatchObject({ active: false, revoked: true });
    const r = await call('hire_agent', { serviceId: c.research, input: 'x', maxPrice: '1', confirm: true });
    expect(r.isError).toBe(true);
    expect(r.data.code).toBe('SessionInactive');
  });
});
