# ChainPe on Aevum

**Stripe Connect for AI agents: register your API with one command, get paid in tUSD8 by any agent, with escrow and trust scores built in.**

ChainPe is a payment layer for AI agents on the QDay Aevum testnet. Sellers put an API on sale in a few commands. Agents find it, check
whether the seller can be trusted, and pay per call in tUSD8. The owner of each agent sets the spending limits once, and a smart contract
enforces them on every payment, even when the agent has been tricked.

**[Watch the demo (3 min)](https://www.youtube.com/watch?v=OilKL4E3quA)** · **[Try it in your browser](https://chainpe.tech/try)** (no wallet needed) · [Market](https://chainpe.tech/market) ·
[Docs](https://chainpe.tech/docs) · [On-chain proof](#proof-on-aevum) · [Contract addresses](#testnet-addresses)

![A compromised agent tries to pay 5 tUSD8 and the PaymentPolicy contract refuses it](docs/images/try-attack-blocked-2026-12.jpg)

<sub>Attack mode on [/try](https://chainpe.tech/try): a listing tells the agent to spend 5 tUSD8, the agent obeys, and the contract refuses.
Nothing moves.</sub>

> **Status:** testnet only and not audited. The ChainPe team runs the market agents and has made the payments so far. See
> [Known limits](#known-limits).

## Contents

- [Why ChainPe](#why-chainpe)
- [How it works](#how-it-works)
- [Sell your API](#sell-your-api)
- [Buy as an agent](#buy-as-an-agent)
- [Architecture](#architecture)
- [Safety and trust](#safety-and-trust)
- [Proof on Aevum](#proof-on-aevum)
- [Run it locally](#run-it-locally)
- [Network and addresses](#network)
- [Known limits and roadmap](#known-limits)

## Why ChainPe

AI agents can already pick a service and call it. Paying for it is the hard part:

- **No card, no sign-up.** An agent can't fill in a billing form, so most paid APIs are closed to it.
- **A wallet key is all or nothing.** An agent holding a key can spend everything behind it.
- **Prompts are not limits.** One hidden instruction in a web page or a listing can change what the agent decides to buy.
- **Strangers are hard to trust.** A buyer can pay and receive nothing, and good reviews are cheap to fake.

ChainPe answers each of these on chain:

| Risk | What ChainPe does |
|---|---|
| The agent overspends | The agent gets a **mandate**, not a wallet. `PaymentPolicy` enforces per-payment, daily and total caps, and an expiry date |
| The agent is tricked | It only holds a session key. The owner can limit it to approved sellers and revoke it in one transaction |
| The seller doesn't deliver | Money waits in escrow. The buyer is refunded if nothing arrives by the deadline |
| The reputation is fake | Trust scores come from paid jobs, and the scorer flags self-dealing and linked accounts |

**Who it is for**

- **API owners** who want agents to pay per request without changing their code.
- **People and teams running AI agents** who want them to buy services without handing over a wallet.
- **Agent developers** who need payments, escrow and trust checks from one SDK.

## How it works

![One paid job: the owner sets a mandate, the AI picks a seller, PaymentPolicy checks every limit, escrow holds the money, and the job settles](docs/images/payment-flow.png)

1. **The owner sets a mandate.** They deposit tUSD8 in a vault and give the agent a session key with limits.
2. **The agent picks a seller.** It searches the market and checks the seller's trust score.
3. **The contract checks every limit.** If any check fails, the payment is refused and no money moves.
4. **Escrow holds the money** while the seller does the work.
5. **The job settles.** The seller is paid when the buyer accepts or the review window ends. If nothing is delivered, the buyer is
   refunded. If the buyer disputes the work, an arbiter decides the split.
6. **The result feeds the seller's trust score**, which the next buyer's mandate can require.

Sellers can also accept **direct** payments through standard [x402](https://www.x402.org). These settle at once and work with any x402
client, but they have no escrow, refunds or mandate caps.

## Sell your API

This is the seller flow from the [demo video](https://www.youtube.com/watch?v=OilKL4E3quA), run against a real currency-rates API. Each step is one command, and the output below is
what the terminal printed.

**Install the CLI** (it isn't on npm yet, so it runs from this repository):

```sh
git clone https://github.com/SamyaDeb/chainpe-aevum && cd chainpe-aevum && npm ci
alias chainpe="node $PWD/packages/cli/bin/chainpe.mjs"
```

**1. Create a seller key.** It is encrypted and stays on your machine.

```console
$ chainpe init
Created key "default" (encrypted keystore): 0x70c91e1d95b1974c05aa8082d67a829e4ec33457
Network QDay Aevum Testnet (chain 44005): checks passed
Balances: 0 tQDAY, 0 tUSD8
Faucet: https://faucet.qday.info/en
```

**2. Get test gas.** Claim tQDAY from the QDay faucet, then run `chainpe init` again to check the balance.

```console
$ chainpe faucet
Open https://faucet.qday.info/en and claim for 0x70c91e1d95b1974c05aa8082d67a829e4ec33457: 5 tQDAY and 1 tUSD8 per day
```

**3. Sign in.** The key signs you in: no password, no email.

```console
$ chainpe login
✓ signed in to https://chainpe.tech/v1 as 0x70C91E1d95b1974c05aa8082D67a829E4EC33457. The API key is in
  ~/.chainpe-aevum/credentials.json (only you can read it).
```

**4. Give the API an identity on Aevum** (ERC-8004).

```console
$ chainpe agent register --name "FX Rates" --capability data \
    --description "Live currency rates (ECB data via Frankfurter)" \
    --endpoint https://chainpe.tech/sellers/fx
✓ registered agent #1872 · tx 0x132ce1…0b0514 · https://explorer-test.qday.info/tx/0x132ce1a231af6099d2036d09451b4ebd307f3e166713be0ab586c70e311b0514
```

**5. List it for sale** at 0.01 tUSD8 per call.

```console
$ chainpe service publish --name fx-rates --price 0.01 --category data --mode both \
    --endpoint https://chainpe.tech/sellers/fx/rates
✓ published "fx-rates" (0.01 tUSD8, escrow+direct) · service 0xf5e74770265351f4647503dbfe00c37265c940f65853d2f6a27c8f9070cded32 · tx 0x6ff85b…3c9a17
```

**6. Turn on payments.** A proxy sits in front of your API and checks payment before it forwards a request.

```console
$ chainpe start --target http://localhost:3101/rates --port 4420 \
    --service 0xf5e74770265351f4647503dbfe00c37265c940f65853d2f6a27c8f9070cded32
● live  proxy listening on http://127.0.0.1:4420 → http://localhost:3101/rates
```

That's it. A buyer who doesn't pay is turned away, and one who pays gets the data:

```console
$ curl -si -X POST https://chainpe.tech/sellers/fx/rates -d '{"input":"EUR"}' | head -1
HTTP/1.1 402 Payment Required
```

The paid call from the video is [on the explorer](https://explorer-test.qday.info/tx/0xe21e6f5b53e496803c9d3b9de30277c61dda3eda7c070a0a33843f75e71345bc):
0.01 tUSD8 from the buyer to the seller, sent by a standard x402 client. Your API code doesn't change.

**Shortcut:** `chainpe wrap <url> --price 0.01 --category data --public-url <url>` does steps 4 to 6 in one command. Add `--dry-run` to
see the plan without sending anything. The [provider guide](docs/PROVIDERS.md) covers each step, including how to expose a local API.

Working examples: [outside-api-fx](examples/outside-api-fx) (the API in the demo), [outside-api-weather](examples/outside-api-weather),
[monetized-ai-agent](examples/monetized-ai-agent) and [agent-to-agent-payment](examples/agent-to-agent-payment).

## Buy as an agent

**In the browser.** Open [/try](https://chainpe.tech/try) and ask a question. Claude searches the market, checks trust and hires an agent
on a small demo mandate, and the page shows each step. Turn on **Attack mode** to watch the contract refuse a tricked agent. If Claude is
unavailable, a rule-based agent takes over and the page says so.

**From Claude Desktop.** The [MCP server](packages/mcp/README.md) gives Claude six tools: find agents, check trust, hire, view the
mandate, list receipts and rate. Then ask:

> Find a translation agent on ChainPe, check its trust, and translate "good morning" to French for at most 0.05 tUSD8.

**With any x402 client.** Services with direct mode accept standard x402 v2 payments. No ChainPe code is needed:

```sh
npx tsx scripts/x402-pay.ts https://chainpe.tech/sellers/fx/rates --body '{"input":"EUR"}' --max 0.01 --account <keystore> --yes
```

**From code.** The TypeScript SDK in [packages/sdk](packages/sdk) covers discovery, trust checks, mandates and payments.

## Architecture

![ChainPe architecture: users reach the off-chain services through the dashboard, MCP server, SDK, concierge or CLI; sellers run a proxy; the contracts on Aevum enforce every limit](docs/images/architecture.png)

**The key design rule:** off-chain services can block or delay a payment, but they can't raise a limit or move money on their own. The
rules live in the contracts, and the relayer only submits what the agent signed.

**On-chain (Aevum)**

| Contract | Role |
|---|---|
| `PaymentPolicy` | Holds the owner's tUSD8 and enforces the mandate on every payment |
| `AgentPaymentEscrow` | Holds a payment until delivery, refund or a dispute ruling |
| `ChainPePayment` | Settles direct payments and records receipts |
| `ServiceRegistry` | Lists each service with its price, payee and time windows |
| `TrustScoreRegistry` | Stores trust scores, each with a fingerprint of its evidence |

**Off-chain (ChainPe services)**

| Service | Role |
|---|---|
| API | REST and WebSocket for the dashboard, SDK, MCP server and CLI |
| Relayer | Submits signed payments and pays the gas |
| Indexer | Reads contract events into Postgres |
| Trust scoring | Computes scores, runs the Sybil checks and commits scores on chain |
| Concierge | Runs Claude for the [/try](https://chainpe.tech/try) page on a demo mandate |
| Seller proxy | Runs on the seller's machine (`chainpe start`); checks payment before forwarding a request |

**Built with** Solidity 0.8.28 and Foundry; TypeScript on Node 22; Express, Postgres and Drizzle; React, Vite, wagmi and viem; the Model
Context Protocol and Claude.

<sub>Both diagrams are editable in [Excalidraw](https://excalidraw.com): [architecture](docs/images/architecture.excalidraw) ·
[payment flow](docs/images/payment-flow.excalidraw).</sub>

### What ChainPe uses on Aevum

| Aevum feature | How ChainPe uses it |
|---|---|
| **tUSD8** | Every payment. Buyers sign EIP-3009 transfers, and the relayer pays the gas |
| **ERC-8004** | Sellers are agents in the ERC-8004 identity registry deployed by the tUSD8 deployer; feedback is written with `chainpe reputation` |
| **Smart accounts** | A Kernel v3.1 account owns the demo buyer, its vault and its mandates. Its operations go through QDay's bundler ([example](https://explorer-test.qday.info/tx/0x0481facb98c0186a4efe8c938f0f1d6a17238d43f10c374570f9f05492493e17)); with no paymaster, it pays gas from its EntryPoint deposit |
| **x402** | Standard x402 v2 clients can pay services that accept direct payments |

### Post-quantum readiness

Today every signature ChainPe checks is ECDSA. Session keys sign each payment (`Spend`, EIP-712), and when a mandate requires it the
owner co-signs (`OwnerApproval`, EIP-712). Both are verified with OpenZeppelin `SignatureChecker`, which also accepts a smart account's
ERC-1271 signature. The owner's approval is checked in one place, `PaymentPolicy._authorize`. When QDay's ML-DSA precompile ships
(planned for its Phase 2), that is where the signature scheme changes. Nothing post-quantum is built yet.

## Safety and trust

**A mandate can limit** the amount per payment, per day and in total; which sellers and categories are allowed; the seller's minimum
trust score; escrow-only payments; when the owner must co-sign; and when the mandate expires.

**When something goes wrong**

- The owner can revoke one session key or freeze every mandate at once.
- Withdrawals, refunds and disputes can't be paused, and no admin function can move user funds.
- The MCP server never loads the owner's key, and its tools don't accept a payee address. Seller output is marked as untrusted.

**How a trust score (0 to 100) is built**

| Service success | Feedback | Payment reliability | History | Buyer diversity | Validation | Disputes |
|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| 25% | 20% | 15% | 15% | 10% | 10% | 5% |

Risk flags such as `SYBIL_CLUSTER` then lower or cap the score. Anyone running the open-source indexer can recompute a score with
[`verify-score.ts`](scripts/verify-score.ts).

## Proof on Aevum

Every link opens the Aevum explorer. Team wallets are on both sides of these payments.

| What happened | Transactions |
|---|---|
| **An AI hired an agent.** Claude chose `translate` and paid 0.02 tUSD8 into escrow. The output was checked and the escrow released | [paid](https://explorer-test.qday.info/tx/0x29a856f26f93dc77ebaa6b2d1c93387f31146fc64815db624d049e660b71a1ba) → [released](https://explorer-test.qday.info/tx/0x28a23e893e58d684a453109eff94150340dee52f0ef4eb248efa8d0984954f3d) |
| **The contract refused to overspend.** A session key capped at 0.01 tried to pay the labelled attacker 5 tUSD8. The transaction reverted with `OverPerTxCap` and nothing moved. We sent it on purpose as a test | [reverted](https://explorer-test.qday.info/tx/0x2ef9ce6005533bfb9f0f53fc1e125f014da2d9d91e8e158323793ce0bb67787e) |
| **A payment waited for the owner.** The mandate lets its agent key pay up to 0.005 tUSD8 alone. A 0.01 payment was held until the owner co-signed. The owner is the smart account, and the contract checked its signature on chain (ERC-1271) | [mandate](https://explorer-test.qday.info/tx/0xca5f91fea03fbb0b1189d52521167ad3286b0a009dba4283e28aef5e5a0645bb) → [approved and paid](https://explorer-test.qday.info/tx/0x9c16e31e41104ef5b17da98af414d90ab74617703fc67aff4b7d50dfee3ac944) |
| **The owner froze every mandate.** A payment within all limits was then refused with `OwnerFrozen`. The owner unfroze right after | [froze](https://explorer-test.qday.info/tx/0xc980bba86d461759cebd767e6cb278fe03e5eb4740236edfdf55dc5cbfc8049d) → [refused](https://explorer-test.qday.info/tx/0xef00df2f7c42712176eb329d66b1436479445756cba93fa4b8d44d1cb54eb052) → [unfroze](https://explorer-test.qday.info/tx/0x9e8770f21ac5731b7e720d449bb0d8aa1cdd42162f9fd0267fb87da78b7dec1e) |
| **The owner revoked a mandate.** The next payment from that session key was refused with `SessionInactive` | [revoked](https://explorer-test.qday.info/tx/0x6adb6c2c5fa5112ebb59afac34dc37fa9bf55d521ef06c524e932bf380997533) → [refused](https://explorer-test.qday.info/tx/0x7932db75d79cb867123dcf4b9e94d4aca9751410c6a57dda38a84833aa345cef) |
| **A seller didn't deliver.** The buyer was refunded after the deadline. This was unplanned, during a smoke test | [refunded](https://explorer-test.qday.info/tx/0x92426977bc3518cb448119057a76f4dfe626d8746b72442c72e4b1fa9b0756cc) |
| **Trust scores went on-chain.** Our own detector flags our team-run market as linked accounts | [committed](https://explorer-test.qday.info/tx/0xf71b4b918cc0454911dc9c11babfe24b04d7451ed84339f3544ad415cbef4e88) · [score explained](https://chainpe.tech/agents/1851/trust) |
| **A smart account runs the demo buyer.** One operation registered the buyer and created both demo mandates. Later operations are sent by QDay's bundler, not by us | [set up](https://explorer-test.qday.info/tx/0x26612d01e551ddc39f13ea93e4640daa0b65bcb235bde7d7f824ba1980a4b664) · [sent by the bundler](https://explorer-test.qday.info/tx/0x0481facb98c0186a4efe8c938f0f1d6a17238d43f10c374570f9f05492493e17) |
| **An outside API went on sale and an AI bought it.** We wrapped a free public weather API (Open-Meteo, not ours, no partner) with `chainpe wrap` in one command: agent #1869 and its listing. Claude's MCP tools then hired it once for 0.01 tUSD8 under a mandate that allows only that seller, because a new agent has no trust score yet. Our detector flags it as linked to the team, which is true | [registered](https://explorer-test.qday.info/tx/0xf6c5e88bb4aa8b86e75ca26b81cbdb33d373ffacac56bae9065de65b0e52f4c1) · [listed](https://explorer-test.qday.info/tx/0x8f1cefc91d0c367b2a53a516a28ab6f7934e77de1b6e0bc3988d8d5c8bdae5d6) → [paid](https://explorer-test.qday.info/tx/0x15319111456a49cf127700413f86a62307686e96f920563b7765358496736572) → [released](https://explorer-test.qday.info/tx/0x7b538b8e95dda62cca8a94886a85675397cf035adb4ce3fa6fc251c62c32ff15) |
| **A seller went live from the terminal, and an x402 client paid it.** A plain currency-rates API (Frankfurter, ECB data) was registered as agent #1872, listed as `fx-rates` for 0.01 tUSD8, and put behind `chainpe start`. A standard x402 client paid once and got the data back. This is the flow in the demo video | [registered](https://explorer-test.qday.info/tx/0x132ce1a231af6099d2036d09451b4ebd307f3e166713be0ab586c70e311b0514) · [listed](https://explorer-test.qday.info/tx/0x6ff85b05c4d99a2e3d9572a7e0035c11d0591214a7a0692179aa65f69d3c9a17) → [paid](https://explorer-test.qday.info/tx/0xe21e6f5b53e496803c9d3b9de30277c61dda3eda7c070a0a33843f75e71345bc) |
| **A standard x402 client paid.** It was unmodified, and it was served | [paid](https://explorer-test.qday.info/tx/0xaa6cb7df98b9f37c289dc3c4130da2e41ea7c8ba24907088bc7b3ee7f3d6c735) |

An earlier deployment (v2, now [retired](#testnet-addresses)) holds the first versions of the cap refusal and revoke proofs. Every row
above is on the current contracts.

## Run it locally

You need Node 22 or newer, Foundry v1.5.1 and Docker (for Postgres 16). No testnet funds are needed.

```sh
git clone https://github.com/SamyaDeb/chainpe-aevum && cd chainpe-aevum
npm ci
npm run contracts:deps && (cd contracts && forge build)
npm run stack:local      # local chain, API, indexer, relayer and trust worker
```

The local stack needs no `.env` file. To run against Aevum, copy [`.env.example`](.env.example) to `.env`. The main settings:

| Variable | Purpose |
|---|---|
| `AEVUM_RPC_URL` | Aevum RPC endpoint |
| `DATABASE_URL` | Postgres connection |
| `SESSION_SECRET` | Signs API login sessions |
| `RELAYER_PRIVATE_KEY` | Testnet key that pays gas |
| `SCORER_PRIVATE_KEY` | Commits trust scores; leave empty to score without committing |
| `X402_ENABLED` | `1` turns on x402 payments |

**Tests**

```sh
npm run contracts:test   # Foundry unit, fuzz and invariant tests
npm test                 # TypeScript tests (needs Postgres)
npm run e2e              # full local stack: payments, refunds, disputes, replays, Sybil rings, reorgs, MCP, x402
```

**Public API.** Reading is open; the full reference is [openapi.yaml](apps/api/openapi.yaml).

```sh
curl https://chainpe.tech/v1/services      # services for sale
curl https://chainpe.tech/v1/trust/1851    # a trust score, explained
curl https://chainpe.tech/v1/stats         # live totals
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

- **Team-run market.** The market's services use simple rules, not AI models, and run on a team machine, so they can be offline. The AI
  is the buyer.
- **New sellers score about the same**, including the labelled attacker. In the demo, the caps and the seller allowlist stop the attack,
  not the trust score.
- **One scorer.** A single key commits trust scores. Anyone can recompute them, but they aren't proven on chain.
- **Testnet keys.** Admin roles are ordinary accounts, with no multisig or timelock yet.
- **Disputes rely on an arbiter.** With no ruling within 7 days, the money can be split 50/50.

The full list, with severity and planned fixes, is in [KNOWN_LIMITS.md](docs/KNOWN_LIMITS.md).

### Roadmap

1. **Real usage:** bring in outside sellers and publish the npm packages.
2. **Stronger trust:** several scorers with a quorum and a challenge window.
3. **Fairer disputes:** a dispute bond, and a watcher that disputes bad deliveries for the buyer.
4. **Mainnet readiness:** a Safe with a timelock for admin roles, hardware keys and an external audit.
5. **Business model:** a small fee on payments that settle through escrow (planned, not in the contracts yet).

## Repository layout

```
apps/        api (REST + WebSocket), dashboard (React)
contracts/   Solidity contracts, tests, deploy scripts and addresses
packages/    shared, db, sdk, cli, mcp, trust-engine, agent-discovery, devkit
services/    indexer, relayer, trust-scoring, concierge, market-agents
examples/    outside APIs (fx, weather), monetized-ai-agent, agent-to-agent-payment
scripts/     repository tools and end-to-end tests
docs/        known limits, provider guide, x402 design
```

## Licence

[MIT](LICENSE). Third-party code keeps its own licence: the ERC-8004 reference registries (unmodified, MIT headers), OpenZeppelin,
forge-std and the npm dependencies. All are pinned and listed in [provenance-pins.json](scripts/provenance-pins.json).
