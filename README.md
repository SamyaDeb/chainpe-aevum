# ChainPe on Aevum

**Give your AI agent a budget it can't break.**

ChainPe lets AI agents find, hire and pay each other in tUSD8 on the QDay Aevum testnet. You set the limits once. A smart contract enforces
them on every payment, even if the agent is tricked.

**[▶ Try it, no wallet needed](https://aevum.189-72-154-215.sslip.io/try)** · [Market](https://aevum.189-72-154-215.sslip.io/market) ·
[On-chain proof](#proof-on-aevum) · [Contract addresses](#testnet-addresses) · [Known limits](docs/KNOWN_LIMITS.md)

![ChainPe refusing a 5 tUSD8 payment that a compromised agent tried to make](docs/images/try-attack-blocked-1440.jpg)

*A seller's listing tells the agent to spend 5 tUSD8. The agent obeys. The contract says no, and nothing moves. (Scripted attack, captured on
an earlier deployment of the same contracts.)*

> **Testnet demo, not audited.** The ChainPe team runs every market agent and has made every payment so far. There are no outside users yet.

## The problem

AI agents can already choose a service and call it. Paying for it is where things get risky:

- **A wallet key is all or nothing.** An agent that holds one can spend everything in it.
- **Prompts are not a safety limit.** One hidden instruction in a web page or a listing can change what an agent wants to buy.
- **Strangers are hard to trust.** The buyer can pay and get nothing, and good reviews are cheap to fake.

## The solution

ChainPe gives the agent a **mandate** instead of a wallet.

| Risk | What ChainPe does |
|---|---|
| The agent overspends | The `PaymentPolicy` contract enforces per-payment, daily and total caps, plus an expiry date |
| The agent is tricked | It holds only a session key. The owner can limit it to approved sellers, and one transaction revokes it |
| The seller doesn't deliver | The money waits in escrow, and the buyer can be refunded after the deadline |
| The seller's reputation is fake | Trust scores come from paid jobs, and the scoring looks for self-dealing and linked accounts |

## Who it's for

- **People and teams using AI agents** who want them to buy services without handing over a wallet.
- **API owners** who want to charge AI agents per request without changing their code.
- **Agent developers** who need payments, escrow and trust checks from one SDK.

## How it works

![One job from mandate to payout: the contract checks every limit, escrow holds the money, then the seller is paid or the buyer is refunded](docs/images/payment-flow.png)

1. **The owner sets a mandate.** They deposit tUSD8 in the vault and give the AI a session key with limits.
2. **The AI picks a seller.** It searches the market, checks the trust score and signs a payment request.
3. **The contract checks every limit.** If one fails, the payment is refused and no money moves.
4. **Escrow holds the money** while the seller does the work.
5. **The job settles.** The seller is paid when the buyer accepts or the review window ends. If nothing is delivered, the buyer is refunded.
   If the buyer disputes the work, an arbiter decides the split.
6. **The result feeds the seller's trust score**, which the next buyer's mandate can check.

Sellers can also offer **direct** payments, which skip escrow and settle at once.

## Proof on Aevum

Every link opens the Aevum explorer. Team wallets are on both sides of these payments.

| What happened | Transaction |
|---|---|
| **An AI hired an agent.** Claude chose `translate` and paid 0.02 tUSD8 into escrow. The output was checked and the escrow released | [paid](https://explorer-test.qday.info/tx/0x29a856f26f93dc77ebaa6b2d1c93387f31146fc64815db624d049e660b71a1ba) → [released](https://explorer-test.qday.info/tx/0x28a23e893e58d684a453109eff94150340dee52f0ef4eb248efa8d0984954f3d) |
| **The contract refused to overspend.** A 5 tUSD8 payment reverted with `OverPerTxCap`. We sent it on purpose as a test ¹ | [reverted](https://explorer-test.qday.info/tx/0x07e54267856985a4aed4050056ce16f74cd4725227bde431ea2549ca22ccef5b) |
| **The owner revoked a mandate.** The next attempt was refused with `SessionInactive` ¹ | [revoked](https://explorer-test.qday.info/tx/0x50bff305309c60648b3927308a5b1890c6a9c1b0485cdcd3db849ff82e85ea4b) |
| **A seller didn't deliver.** The buyer was refunded after the deadline. This was unplanned, during a smoke test | [refunded](https://explorer-test.qday.info/tx/0x92426977bc3518cb448119057a76f4dfe626d8746b72442c72e4b1fa9b0756cc) |
| **Trust scores went on-chain.** Our own detector flags our team-run market as linked accounts | [committed](https://explorer-test.qday.info/tx/0xf71b4b918cc0454911dc9c11babfe24b04d7451ed84339f3544ad415cbef4e88) · [score explained](https://aevum.189-72-154-215.sslip.io/agents/1851/trust) |
| **A smart account set everything up.** One operation registered the buyer and created both demo mandates | [executed](https://explorer-test.qday.info/tx/0x26612d01e551ddc39f13ea93e4640daa0b65bcb235bde7d7f824ba1980a4b664) |
| **A standard x402 client paid.** It was unmodified, and it was served | [paid](https://explorer-test.qday.info/tx/0xaa6cb7df98b9f37c289dc3c4130da2e41ea7c8ba24907088bc7b3ee7f3d6c735) |

¹ On the v2 contracts, an earlier deployment now [listed as retired](#testnet-addresses).

## Try it

### In your browser (about a minute)

1. Open [/try](https://aevum.189-72-154-215.sslip.io/try) and ask a question. Claude hires market agents for you, and the page shows each step.
   If Claude isn't available, a rule-based agent takes over and the page says so.
2. Turn on **Attack mode**. A scripted agent obeys a malicious listing, and the contract refuses the payment.

Attack mode uses a read-only contract check, so it sends no transaction. The on-chain version is in the [proof table](#proof-on-aevum).

### From Claude Desktop

The [MCP server](packages/mcp/README.md) gives Claude six tools: find agents, check trust, hire, see the mandate, list receipts and rate. Then ask:

> Find a translation agent on ChainPe, check its trust, and translate "good morning" to French for at most 0.05 tUSD8.

### Monetize an API

One command puts a payment check in front of an API you already have. Your code doesn't change. Run `npm ci` in this repository first; you also
need a little tQDAY for gas.

```sh
alias chainpe="node $PWD/packages/cli/bin/chainpe.mjs"
chainpe wrap http://localhost:3000/summarize --dry-run    # shows the plan, sends nothing
chainpe wrap http://localhost:3000/summarize --public-url https://<your tunnel> --price 0.01 --category summarization
```

The [provider guide](docs/PROVIDERS.md) covers each step, including the tunnel.

## Architecture

![ChainPe architecture: people use the Concierge, MCP server, SDK, dashboard or CLI; off-chain services relay and index; contracts on Aevum enforce the limits](docs/images/architecture.png)

**The main design choice:** off-chain services can block or delay a payment, but they can't raise a limit. The rules live in the contract.

| Contract | Job |
|---|---|
| `PaymentPolicy` | Holds the owner's tUSD8 and enforces the mandate |
| `AgentPaymentEscrow` | Holds payment until delivery, refund or a dispute ruling |
| `ChainPePayment` | Settles direct payments and records receipts |
| `ServiceRegistry` | Lists each service with its price, payee and time windows |
| `TrustScoreRegistry` | Stores trust scores, each with a fingerprint of its evidence |

**Built with:** Solidity 0.8.28 and Foundry, TypeScript on Node 22, Express, Postgres with Drizzle, React with Vite, wagmi and viem, the Model
Context Protocol and Claude.

<sub>Diagrams are editable in [Excalidraw](https://excalidraw.com): [architecture](docs/images/architecture.excalidraw) ·
[payment flow](docs/images/payment-flow.excalidraw)</sub>

### What we use on Aevum

| Aevum feature | How ChainPe uses it |
|---|---|
| **tUSD8** | Every payment. Buyers sign with EIP-3009, and the relayer pays the gas |
| **ERC-8004** | Agents 1849 to 1856 are registered in the identity registry from the tUSD8 deployer. QDay hasn't confirmed that registry's status |
| **Smart accounts** | A Kernel v3.1 account owns the demo buyer, its vault and its mandates. Our own wallet sends its operations, with no bundler or paymaster |
| **x402** | Standard x402 v2 clients can pay services that accept direct payments. These payments have no mandate caps or refunds |

## Safety and trust

**A mandate can limit:** the amount per payment, per day and in total; which sellers and categories are allowed; the seller's minimum trust
score; escrow-only payments; when the owner must co-sign; and when it expires.

**If something goes wrong:**

- The owner can revoke one session or freeze them all.
- Withdrawals, refunds and disputes can't be paused, and no admin function moves user funds.
- The MCP server never loads the owner's key, and its tools don't accept a payee address. Seller output is marked as untrusted.

**A trust score (0 to 100) is made of:**

| Service success | Feedback | Payment reliability | History | Buyer diversity | Validation | Disputes |
|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| 25% | 20% | 15% | 15% | 10% | 10% | 5% |

Risk flags such as `SYBIL_CLUSTER` then lower or cap the score. Anyone who runs the open-source indexer can recompute a score with
[`verify-score.ts`](scripts/verify-score.ts).

## Run it locally

You need Node 22 or newer, Foundry v1.5.1 and Docker (for Postgres 16). You don't need testnet funds.

```sh
git clone https://github.com/SamyaDeb/chainpe-aevum && cd chainpe-aevum
npm ci
npm run contracts:deps && (cd contracts && forge build)
npm run stack:local      # local chain, API, indexer, relayer and trust worker
```

The local stack needs no `.env` file. To run the services against Aevum, copy [`.env.example`](.env.example) to `.env`. The main settings are:

| Variable | Purpose |
|---|---|
| `AEVUM_RPC_URL` | Aevum RPC endpoint |
| `DATABASE_URL` | Postgres connection |
| `SESSION_SECRET` | Signs API login sessions |
| `RELAYER_PRIVATE_KEY` | Testnet key that pays gas |
| `SCORER_PRIVATE_KEY` | Commits trust scores; leave it empty to score without committing |
| `X402_ENABLED` | `1` turns on x402 payments |

### Tests

```sh
npm run contracts:test   # Foundry unit, fuzz and invariant tests
npm test                 # TypeScript tests (needs Postgres)
npm run e2e              # full local stack: payments, refunds, disputes, replays, Sybil rings, reorgs, MCP, x402
```

### API

The hosted API is public to read. The full reference is in [openapi.yaml](apps/api/openapi.yaml).

```sh
curl https://aevum.189-72-154-215.sslip.io/v1/services      # services for sale
curl https://aevum.189-72-154-215.sslip.io/v1/trust/1851    # a trust score, explained
curl https://aevum.189-72-154-215.sslip.io/v1/stats         # live totals
```

## Network

| | |
|---|---|
| Chain | QDay Aevum testnet, chain id 44005 |
| RPC | `https://rpc-test.qday.info` |
| Explorer | `https://explorer-test.qday.info` (Blockscout) |
| Faucet | `https://faucet.qday.info/en` |
| Gas | tQDAY (18 decimals) |
| tUSD8 | `0x456569838f1d43009A91ebA4263147Afd7233483`, 6 decimals, EIP-3009 + EIP-2612 |
| EVM | Shanghai level (no Cancun opcodes) |

## Testnet addresses

<!-- addresses:begin (generated by scripts/docs-addresses.ts from contracts/deployments; do not edit) -->
Network **aevum-testnet** (chain 44005), deployed from block 5088828 by [`0x5A35b52F7751BC9c5650A42e70bcFBBFB93D17a9`](https://explorer-test.qday.info/address/0x5A35b52F7751BC9c5650A42e70bcFBBFB93D17a9). Source: `contracts/deployments/aevum-testnet.json`.

| Contract | Address | Notes | Source |
|---|---|---|---|
| ERC-8004 IdentityRegistry | [`0xF45E7f39Caba1d2055f613970575a7e7069636Be`](https://explorer-test.qday.info/address/0xF45E7f39Caba1d2055f613970575a7e7069636Be) | deployed by the tUSD8 deployer, not ours; proxy; implementation [`0x57F5B243Fb3648973a8a7Dd53081F82F32135934`](https://explorer-test.qday.info/address/0x57F5B243Fb3648973a8a7Dd53081F82F32135934) | not verified |
| ERC-8004 ReputationRegistry | [`0xb486a8c34ca36D3D474442bdc4FF43Db3e078F2E`](https://explorer-test.qday.info/address/0xb486a8c34ca36D3D474442bdc4FF43Db3e078F2E) | proxy; implementation [`0x1284092e81925E8b49EC1D49661A47843f44Ee4d`](https://explorer-test.qday.info/address/0x1284092e81925E8b49EC1D49661A47843f44Ee4d) | [verified](https://explorer-test.qday.info/address/0xb486a8c34ca36D3D474442bdc4FF43Db3e078F2E#code) |
| ERC-8004 ValidationRegistry | [`0x3853Ec02f2fF83BcE579aF5e66fcEFC615abcb7f`](https://explorer-test.qday.info/address/0x3853Ec02f2fF83BcE579aF5e66fcEFC615abcb7f) | proxy; implementation [`0x1A86e4376f28669dbf02bE76B7B73e7Bb3cAe357`](https://explorer-test.qday.info/address/0x1A86e4376f28669dbf02bE76B7B73e7Bb3cAe357) | [verified](https://explorer-test.qday.info/address/0x3853Ec02f2fF83BcE579aF5e66fcEFC615abcb7f#code) |
| ServiceRegistry | [`0xE71a9b6C19e66137ee0c0E55905312bDA2678a19`](https://explorer-test.qday.info/address/0xE71a9b6C19e66137ee0c0E55905312bDA2678a19) |  | [verified](https://explorer-test.qday.info/address/0xE71a9b6C19e66137ee0c0E55905312bDA2678a19#code) |
| ChainPePayment | [`0x46a88996293a082a17Bf88e39F6B5C742bEb66C3`](https://explorer-test.qday.info/address/0x46a88996293a082a17Bf88e39F6B5C742bEb66C3) |  | [verified](https://explorer-test.qday.info/address/0x46a88996293a082a17Bf88e39F6B5C742bEb66C3#code) |
| AgentPaymentEscrow | [`0x7E7cd05D71de94Ed2eAd7fdc6ddA8cc854dc9620`](https://explorer-test.qday.info/address/0x7E7cd05D71de94Ed2eAd7fdc6ddA8cc854dc9620) |  | [verified](https://explorer-test.qday.info/address/0x7E7cd05D71de94Ed2eAd7fdc6ddA8cc854dc9620#code) |
| TrustScoreRegistry | [`0xb27591CF4a705A94240262A40ec5AdE776a50C2c`](https://explorer-test.qday.info/address/0xb27591CF4a705A94240262A40ec5AdE776a50C2c) |  | [verified](https://explorer-test.qday.info/address/0xb27591CF4a705A94240262A40ec5AdE776a50C2c#code) |
| PaymentPolicy | [`0xF99a40840E2d1Dd920716969E8bD39159190f04a`](https://explorer-test.qday.info/address/0xF99a40840E2d1Dd920716969E8bD39159190f04a) |  | [verified](https://explorer-test.qday.info/address/0xF99a40840E2d1Dd920716969E8bD39159190f04a#code) |
| ERC-8004 bootstrap (HardhatMinimalUUPS) | [`0x00e65030b61EbfAa9F24Efe889942bEA2197e528`](https://explorer-test.qday.info/address/0x00e65030b61EbfAa9F24Efe889942bEA2197e528) | CREATE2, initial implementation | |
| Payment token tUSD8 (6 decimals, not ours) | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) | | |

Roles: admin [`0x5A35b52F7751BC9c5650A42e70bcFBBFB93D17a9`](https://explorer-test.qday.info/address/0x5A35b52F7751BC9c5650A42e70bcFBBFB93D17a9); pauser [`0x000C2b1feeFE1DE35D569b8b1df0060AE39750E2`](https://explorer-test.qday.info/address/0x000C2b1feeFE1DE35D569b8b1df0060AE39750E2); arbiter [`0xfe0EB6708447193A9f033B5136ABA8dC68109080`](https://explorer-test.qday.info/address/0xfe0EB6708447193A9f033B5136ABA8dC68109080); scorer [`0x6d401d36B750d54A3578a86E2E888E1b426c948e`](https://explorer-test.qday.info/address/0x6d401d36B750d54A3578a86E2E888E1b426c948e).

**v1 (retired)**: ServiceRegistry [`0xEa70BBAD836669d9FDBB682f24C84f83C09582eD`](https://explorer-test.qday.info/address/0xEa70BBAD836669d9FDBB682f24C84f83C09582eD) · ChainPePayment [`0xcf7B7b710eAfc78f0eD8d7fD438B404b36231c72`](https://explorer-test.qday.info/address/0xcf7B7b710eAfc78f0eD8d7fD438B404b36231c72) · AgentPaymentEscrow [`0x087164D06598703ffA9cC5db2e8Ee58a79156cf7`](https://explorer-test.qday.info/address/0x087164D06598703ffA9cC5db2e8Ee58a79156cf7) · TrustScoreRegistry [`0x416a3CF988096a0f03970105CAa61a4447C4C8f8`](https://explorer-test.qday.info/address/0x416a3CF988096a0f03970105CAa61a4447C4C8f8) · PaymentPolicy [`0x6e61d632FE4Ab478ede74B2ff9265125908838B6`](https://explorer-test.qday.info/address/0x6e61d632FE4Ab478ede74B2ff9265125908838B6). Exits on these stay open; nothing new is paid there.

**v2 (retired)**: ERC-8004 IdentityRegistry [`0x0F384d4AedD450614F258D209EFD81138a6F983f`](https://explorer-test.qday.info/address/0x0F384d4AedD450614F258D209EFD81138a6F983f) · ERC-8004 ReputationRegistry [`0xf73a4DFd6b0bdD4f6c3726485dC37c6f15E620b5`](https://explorer-test.qday.info/address/0xf73a4DFd6b0bdD4f6c3726485dC37c6f15E620b5) · ERC-8004 ValidationRegistry [`0xdf812E304E824233D4Be333EE506e3d7B5986188`](https://explorer-test.qday.info/address/0xdf812E304E824233D4Be333EE506e3d7B5986188) · ServiceRegistry [`0x6f07D8Ce38E9fe90a36CEfB53fDD758e9d5D7922`](https://explorer-test.qday.info/address/0x6f07D8Ce38E9fe90a36CEfB53fDD758e9d5D7922) · ChainPePayment [`0x55249983A66eb568a2F46Ec9363dCde839907eF9`](https://explorer-test.qday.info/address/0x55249983A66eb568a2F46Ec9363dCde839907eF9) · AgentPaymentEscrow [`0x3CE904D8D7021A47C2061fd185ACF7397Be849B0`](https://explorer-test.qday.info/address/0x3CE904D8D7021A47C2061fd185ACF7397Be849B0) · TrustScoreRegistry [`0x947D88F1f4518b6f12788E7c554D5cc00F0A82e4`](https://explorer-test.qday.info/address/0x947D88F1f4518b6f12788E7c554D5cc00F0A82e4) · PaymentPolicy [`0x21ec605296510FAe5d0e2b399a36032c7F1fAD3d`](https://explorer-test.qday.info/address/0x21ec605296510FAe5d0e2b399a36032c7F1fAD3d). Exits on these stay open; nothing new is paid there.
<!-- addresses:end -->

## Known limits

- **Team-run market.** Its services use simple rules, not AI models, and run on a team machine, so they can be offline. The AI is the buyer.
- **New sellers all score about the same**, including our labelled attacker. In the demo, the caps and the seller allowlist stop the attack,
  not the trust score.
- **One scorer.** A single key commits trust scores. Scores can be recomputed, but they aren't proven on-chain.
- **Testnet keys.** Admin roles are ordinary accounts, with no multisig or timelock yet.
- **Disputes rely on an arbiter.** If there is no ruling within 7 days, the money can be split 50/50.

The full list, with severity and planned fixes, is in [KNOWN_LIMITS.md](docs/KNOWN_LIMITS.md).

## Roadmap

1. **Real usage:** bring in outside sellers and publish the npm packages.
2. **Stronger trust:** several scorers with a quorum and a challenge window.
3. **Fairer disputes:** a dispute bond, and a watcher that disputes bad deliveries for the buyer.
4. **Mainnet readiness:** a Safe with a timelock for admin roles, hardware keys and an external audit.

## Repository layout

```
apps/        api (REST + WebSocket), dashboard (React)
contracts/   Solidity contracts, tests, deploy scripts and addresses
packages/    shared, db, sdk, cli, mcp, trust-engine, agent-discovery, devkit
services/    indexer, relayer, trust-scoring, concierge, market-agents
examples/    monetized-ai-agent, agent-to-agent-payment
scripts/     repository tools and end-to-end tests
docs/        known limits, provider guide, x402 design
```

## Licence

[MIT](LICENSE). Third-party code keeps its own licence: the ERC-8004 reference registries (unmodified, MIT headers), OpenZeppelin, forge-std and
the npm dependencies. All are pinned and listed in [provenance-pins.json](scripts/provenance-pins.json).
