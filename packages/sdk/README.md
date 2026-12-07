# packages/sdk

TypeScript SDK for consumers and providers: payments (EOA or `viaPolicy`), requests, agents, services, policy, trust, reputation; `src/generated/api.ts` is the typed API client (generated).

## Sell from your own Express app

`requirePayment` answers 402 with the price and lets a request through once per confirmed payment, from ChainPe clients and from any x402 v2 client
(the service must accept direct mode for x402). Publish the service first (`chainpe service publish`). This block is run by `test/provider.test.ts`.

```ts
import express from 'express';
import { ChainPe } from '@chainpe-aevum/sdk';
import { requirePayment } from '@chainpe-aevum/sdk/provider';

const cp = new ChainPe({ network: 'aevum-testnet', apiUrl: process.env.CHAINPE_API_URL });
const serviceId = process.env.SERVICE_ID as `0x${string}`;
const app = express();
app.post('/price', requirePayment({ cp, serviceId }), (_req, res) => void res.json({ btc: '97000' }));
export const server = app.listen(3000);
```

- What was paid is remembered in `./.chainpe/<serviceId>.json` (one process per service). Keep that file: it is the replay protection.
- Escrow service: `requirePayment({ cp, serviceId }), withEvidence(cp, handler)`, with the provider key in `cp` (`account`), so the evidence is submitted before the answer leaves.
- An x402 payment is a plain transfer: no receipt contract, no caps, no refund ([ADR 011](../../docs/adr/011-x402-v2-facilitator.md)).
