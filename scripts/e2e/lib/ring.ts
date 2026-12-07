/**
 * E2E-09 fixture: a group of agents funded by ONE wallet (tUSD8 `Transfer`s from the funder, indexed as their first funder) that pay
 * each other around a cycle (X→Y→Z→X, equal amounts, each round closing within an hour) and rate every job 100.
 * `registerTogether` registers the owners within minutes of each other (a second weak clustering signal: they merge into one
 * cluster); otherwise registrations are a day apart and only the common funder links them.
 */
import { createWalletClient, http, type Address } from 'viem';
import {
  fundAccount,
  giveFeedback,
  newActor,
  payDirect,
  paymentCall,
  publishService,
  registerAgent,
  send,
  type Actor,
} from '@chainpe-aevum/devkit';
import { fiatTokenAbi, toAtomic, toViemChain, type Hex32 } from '@chainpe-aevum/shared';
import type { Stack } from './stack.ts';

export interface RingMember {
  owner: Actor;
  agentId: bigint;
  serviceId: Hex32;
}

export async function seedRing(
  s: Stack,
  o: { size: number; rounds: number; registerTogether: boolean; amount?: bigint; host: string },
): Promise<{ funder: Actor; members: RingMember[]; lastEventBlock: bigint }> {
  const amount = o.amount ?? toAtomic('0.1');
  const funder = await newActor(s.dc, toAtomic('10'));
  const relayer = await newActor(s.dc);
  const members: RingMember[] = [];
  for (let i = 0; i < o.size; i++) {
    if (!o.registerTogether && i > 0) await s.clock.warp(86_400);
    const owner = await newActor(s.dc);
    await fundAccount(s.dc, owner.address, {}); // gas only (anvil): the tUSD8 comes from the funder
    await send(s.dc, funder, s.dc.cfg.paymentTokens[0]!.address, fiatTokenAbi, 'transfer', [
      owner.address,
      toAtomic('3'),
    ]);
    const agentId = await registerAgent(s.dc, owner, `https://${o.host}${i}.example/registration.json`);
    const serviceId = await publishService(s.dc, owner, agentId, {
      name: 'research',
      price: amount,
      category: 'research',
      modes: 1,
      endpoint: `https://${o.host}${i}.example/research`,
    });
    members.push({ owner, agentId, serviceId });
  }
  for (let r = 0; r < o.rounds; r++) {
    await s.clock.warp(600);
    for (let i = 0; i < members.length; i++) {
      const payer = members[i]!;
      const payee = members[(i + 1) % members.length]!;
      const p = await payDirect(s.dc, relayer, payer.owner, {
        serviceId: payee.serviceId,
        payeeAgentId: payee.agentId,
        payerAgentId: payer.agentId,
        payTo: payee.owner.address,
        amount,
      });
      await paymentCall(s.dc, payer.owner, 'confirmService', [p.paymentId, 1]);
      await giveFeedback(s.dc, payer.owner, payee.agentId, 100n, p.intent.requestId);
    }
  }
  return { funder, members, lastEventBlock: await s.dc.publicClient.getBlockNumber() };
}

export const addresses = (m: RingMember[]): Address[] => m.map((x) => x.owner.address);
export { createWalletClient, http, toViemChain };
