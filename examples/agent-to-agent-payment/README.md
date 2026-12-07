# examples/agent-to-agent-payment

> **TESTNET / LOCAL ONLY.** This example runs on a local anvil chain (default) or on QDay Aevum **testnet**. tUSD8 has no value.
> Never use a real key or a key that holds mainnet funds: create throwaway keys with `chainpe keys new`.

A **consumer agent** ([src/consumer.ts](src/consumer.ts)) that buys a research brief from another agent with the SDK
(`@chainpe-aevum/sdk`), paying from a **PaymentPolicy** vault through a **session key** (the agent never holds the owner's key or
tUSD8, and pays no gas for the payment):

| Step | SDK call | What happens |
|---|---|---|
| owner setup | `agents.register` (sets the final card), `policy.deposit`, `policy.createSession` | consumer agent; 2 tUSD8 into the vault; a `standard` session (maxPerTx 1, daily 3, total 5, 7 days) |
| 1. discover | `cp.services.discover({ q: 'research' })` | ranked services ≤ 1 tUSD8, escrow mode |
| 2. trust | `cp.trust.evaluate(agentId, { amount, sessionKey, serviceId })` | score, confidence, and what the session would do (tier, owner approval) |
| 3. pay | `cp.request(serviceId, { viaPolicy, maxAmount, autoConfirm: 'on-match' })` | vault funds the escrow (relayer, gasless); waits for `confirmed` (3 blocks); calls the provider |
| 4. verify | (inside `request`) + `cp.payments.verify` | the provider's evidence `outputHash` = keccak256(body received); the indexed payment = chain |
| 5. confirm | (inside `request`) | session-signed ConsumerAction, relayed → `EscrowReleased` to the provider |
| 6. feedback | `cp.reputation.give(requestId, 90, comment, { from: sessionKey })` | ERC-8004 feedback, counted (the session key gets 0.01 native for gas) |

**Owner approval.** A brand-new provider has trust score 43 with confidence 0. The `standard` preset puts such a payee in the
**reduced tier + owner approval** band (score ≥ 40, but below 60 / confidence 0). This example runs as the owner, so it co-signs the
OwnerApproval in the same process (`viaPolicy.owner`): the run shows `needs owner approval` at step 2 and continues without waiting.
An unattended agent would leave out `owner` and pass `onApprovalRequired`: the SDK then waits while the owner approves in the
dashboard or with `chainpe policy approve <intentId>` on the owner's machine.


## Prerequisites

- Node ≥ 22.12 and `npm install` at the repo root; Docker running; Foundry (`anvil`, `forge`) v1.5.1
- A provider to buy from: run [../monetized-ai-agent](../monetized-ai-agent/README.md) first (stack, `setup`, `npm start`), keep it running

## Run it locally (≈ 5 minutes once the provider is up)

In a new terminal at the repo root, with the local stack (`npm run stack:local`) and the provider (`npm start -w
@chainpe-aevum/example-monetized-ai-agent`) running:

```sh
set -a; . ./.chainpe-local.env; set +a
export CHAINPE_KEY_PASSPHRASE='choose-a-local-passphrase'   # the same keystore as the provider is fine

npx chainpe keys new consumer-owner              # holds tUSD8, signs the deposit, the session and the owner approval
npx chainpe keys new consumer-session            # the agent's session key: no tUSD8, never the owner's key
curl -s -X POST "$CHAINPE_LOCAL_FAUCET_URL" -H 'content-type: application/json' \
  -d "{\"address\":\"$(npx chainpe keys export-address consumer-owner)\"}"
# {"address":"0x…","native":"10","tusd8":"5"}

npm start -w @chainpe-aevum/example-agent-to-agent-payment
```

Expected output (ids and hashes differ):

```
network Local anvil (shanghai) (chain 31337) · owner 0x5039…86B6 · session key 0x3efb…5F60
✓ registered consumer agent #2
✓ deposited 2 tUSD8 into the PaymentPolicy vault
vault balance 2 tUSD8
✓ session "standard" for 0x3efb…5F60: maxPerTx 1, daily 3, total 5 tUSD8 · trust: min 40, full 80, approval below 60
1. discovered "research" by agent #1: 0.5 tUSD8 · service 0x64aa…8526
2. trust: score 43/100, confidence 0, band low → tier reduced, needs owner approval (This payment needs owner approval (0.50 tUSD8 to a payee with confidence 0). …)
3. paid 0.5 tUSD8 from the vault (escrow funded, confirmed) · tx 0xf5dc…839a
   provider answered 200: "ERC-8004 gives agents an on-chain identity (an ERC-721 in the IdentityRegistry),…" (3 sources)
4. verified: the evidence 0x5018…6609 commits to exactly the body we received
5. confirmed (session-signed ConsumerAction, relayed): escrow released · tx 0x629b…2b102
   payments.verify: indexed payment = chain: true
   sent 0.01 ETH to the session key for the feedback tx
6. feedback 90 given from the session key · tx 0xe700…90e6 · provider now has 1 counted feedback
summary {"serviceId":"0x64aa…","providerAgentId":"1","consumerAgentId":"2","requestId":"0x…","paymentId":"0x…",…}
```

The provider terminal prints `[research-agent] POST /research #1 → 200 (3 sources)`. Running it again pays again from the same session
(each run is a new request; daily cap 3 tUSD8). After the feedback the trust worker rescores the provider; see
`npx chainpe trust show <providerAgentId>` or the dashboard.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `CHAINPE_NETWORK`, `CHAINPE_API_URL` | (required) | `local` or `aevum-testnet`; the ChainPe API (…/v1) |
| `LOCAL_RPC_URL`, `CHAINPE_DEPLOYMENT_FILE`, `CHAINPE_CONFIRMATIONS` | from `.chainpe-local.env` | local chain only |
| `CHAINPE_KEY_PASSPHRASE` | (required) | keystore passphrase (`$CHAINPE_HOME/keys`, default `~/.chainpe-aevum`) |
| `CONSUMER_OWNER_KEY` / `CONSUMER_SESSION_KEY` | `consumer-owner` / `consumer-session` | keystore key names |
| `CONSUMER_OWNER_PRIVATE_KEY` / `CONSUMER_SESSION_PRIVATE_KEY` | — | **CI only**: raw keys instead of the keystore (a warning is printed; keys never are) |
| `CHAINPE_SERVICE_ID` | first discovered | buy this service instead of the top-ranked one |
| `CONSUMER_DEPOSIT_TUSD8` | `2` | deposited when the vault holds less than 1 tUSD8 |
| `CONSUMER_QUESTION` | an ERC-8004 question | the research question |

The consumer agent id is kept in `$CHAINPE_HOME/examples/agent-to-agent-payment.json` (per deployment). A session key belongs to one
session for good: if it was revoked, expired or spent, create another key (`npx chainpe keys new consumer-session-2`,
`CONSUMER_SESSION_KEY=consumer-session-2`).

## On Aevum testnet

ChainPe is deployed on Aevum testnet: contract addresses are in the [README address table](../../README.md#testnet-addresses)
(generated from `contracts/deployments/aevum-testnet.json`) and the live API is `https://aevum.189-72-154-215.sslip.io/v1`.

Same commands with `CHAINPE_NETWORK=aevum-testnet`, `CHAINPE_API_URL=https://aevum.189-72-154-215.sslip.io/v1` and no `.chainpe-local.env`.
Fund `consumer-owner` at the faucet (`npx chainpe faucet`: tQDAY for gas and 1 tUSD8 per day), and set `CONSUMER_DEPOSIT_TUSD8=1`.
This **spends faucet funds** (the deposit, the 0.5 tUSD8 payment, gas and 0.01 tQDAY for the session key) and is **not run by CI**.

**UNVERIFIED:** this example has not been run by hand against the testnet deployment yet. To verify: run it against a testnet
provider; the `summary` line's `confirmTx` must show `EscrowReleased` in the explorer and
`npx chainpe reputation show <providerAgentId> --network aevum-testnet` one counted feedback.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `timed out … waiting for a research service` | the provider's `setup` did not run on this stack, or the stack was restarted (run `setup` again) |
| `timed out … the provider's committed trust score` | the trust worker or publisher is not running: use `npm run stack:local`, not a bare anvil |
| `POLICY_REJECTED` / a vault reason | the session cannot pay this provider (score below 40, caps spent, expired): see step 2's line |
| `session key … already has a session that cannot pay now` | create a new session key (see above) |
| deposit reverts | the owner has no tUSD8: run the faucet `curl` again |
| `fetch failed` calling the provider | the provider's `npm start` is not running (the payment stays in escrow: the consumer can claim a refund after the completion window, `npx chainpe policy refunds claim`) |
| `CLIENT_MISMATCH` on feedback | feedback must come from the session key that paid (`{ from: sessionKey }`) |

CI runs this example and the provider together: `scripts/e2e/scenarios/examples-smoke.e2e.ts`.
