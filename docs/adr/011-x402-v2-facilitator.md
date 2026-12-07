# ADR 011: x402 v2 through a facilitator over plain EIP-3009 transfers

Status: accepted

## Context

Generic agents pay HTTP endpoints with x402 v2. Its scheme `exact` on EVM asks the client to sign an EIP-3009 `TransferWithAuthorization`
with a random nonce to the seller's address. `ChainPePayment` and `AgentPaymentEscrow` take a `ReceiveWithAuthorization` addressed to the
contract with `nonce = paymentId`. The contracts are frozen, so they cannot take an x402 payload.

Specification read: `x402-foundation/x402` at commit **`b76751b108605fe958fd99c6c0014dc8e608f02f`**:
`specs/x402-specification-v2.md`, `specs/transports-v2/http.md`, `specs/schemes/exact/scheme_exact_evm.md`. What we rely on:

| Part | What it defines | Where we use it |
|---|---|---|
| core §5.1 | `PaymentRequired { x402Version, error, resource, accepts[], extensions }`; `accepts[]`: `scheme, network (CAIP-2), amount, asset, payTo, maxTimeoutSeconds, extra` | the 402 offer |
| core §5.2 | `PaymentPayload { x402Version, accepted, payload: { signature, authorization: { from, to, value, validAfter, validBefore, nonce } } }` | what the client sends |
| core §6.1 | `extra.paymentFlow`: "upfront" = settle → resource → respond; it must be announced when it is not the default `authorization` | we settle before serving |
| core §7, §8, §9 | `/verify`, `/settle`, `/supported`, the discovery item shape, error codes, `settlement_pending` with the broadcast hash | `/v1/x402/*` |
| HTTP transport | base64 JSON in `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE` | proxy and middleware |
| exact / EVM §1 | `extra.name` + `extra.version` = the token's EIP-712 domain; the facilitator calls `transferWithAuthorization` | signing and settling |

## Decision

A facilitator in the ChainPe API, with the existing relayer process as the sender. The payer's money goes straight to the provider.

### Mapping

| x402 v2 | ChainPe |
|---|---|
| `network` | `cfg.caip2` (`eip155:44005`; `eip155:31337` locally) |
| `asset`, `extra.name`, `extra.version` | the configured payment token and its EIP-712 domain (tUSD8, `"2"`), never taken from the payload |
| `payTo`, `amount` | the service's **current on-chain** `payTo` and `price` (ServiceRegistry) |
| `extra.serviceId` | the ChainPe service. The client echoes it in `accepted`; it is not signed, see "one authorization, one service" |
| `extra.paymentFlow` | `upfront` |
| `maxTimeoutSeconds` | 300 |
| `extensions.chainpe.info` | the existing ChainPe quote. Body and `X-ChainPe-Quote` are unchanged, so ChainPe clients keep working |
| `authorization.(from, nonce)` | the idempotency key and the served-once key |

### Checks before anything is sent

Version 2, scheme `exact`, transfer method `eip3009`; network; asset; `to` = the service's on-chain `payTo`; `value` **exactly** the on-chain
price (neither less nor more); service active and accepting direct mode; `validAfter` < now, 30 s ≤ `validBefore` − now ≤ 3600 s (block
time); 65-byte signature that recovers to `from`; `authorizationState` unused; balance; (an authorization that already made this transfer skips window, balance and simulation: it is paid) `eth_call` of the exact transfer. The relayer repeats
the service, window, nonce and simulation checks right before it sends, because no contract enforces price and `payTo` for a plain transfer.

### Settlement

`x402_settlements`, unique on `(chain_id, asset, from_address, nonce)`: `signed` (API) → `submitted` → `included` → `confirmed` | `failed`
(relayer). `success: true` only at `confirmed` (the network's confirmations, 3 on Aevum, canonical block re-checked).

- **Off by default.** `X402_ENABLED=1` is needed on the API (else every `/x402` route is 503 `X402_DISABLED`) and on the relayer (else it ignores the table). Proxies offer x402 only while `GET /x402/supported` names their network.
- **Commit, then broadcast.** The relayer commits the signed transaction, its nonce and hash as `submitted` before it sends it, and sends the stored bytes again until they are mined. So `signed` always means "no transaction of ours exists", whatever crashed or timed out.
- **Idempotent.** The unique key decides between parallel calls, the relayer sends under a row lock, and a repeated settle returns the same transaction.
- **One authorization, one service.** The first settle binds it to its `serviceId`; a second service with the same `payTo` and price gets `invalid_exact_evm_nonce_already_used`.
- **Front-run.** The payload is public once broadcast and anybody can submit it; the money still reaches the provider. If the nonce is used, we look up `AuthorizationUsed(from, nonce)` in the last 2000 blocks and accept only when the token's next log is exactly `Transfer(from, payTo, value)`. Then it is reported as settled with that transaction, also after its window closed. Anything else is a spent nonce, but only once it has the confirmations; a used nonce without a readable log is "ask again" until it was already used 10 blocks ago.
- **Reorg.** A transaction that loses its receipt before the confirmations is broadcast again (ours) or settled by us (a front-runner's).
- **"Failed" is a statement about the chain.** It is given only after the reason has the confirmations (revert, expiry) and the authorization was read again. If the authorization can still be used, the answer says so (`unexpected_settle_error`: send the same payment again).
- **Nonces.** One unmined nonce would freeze every later relayer transaction, ChainPe payments included. A send that did not happen rolls its reservation back; a given-up transaction's nonce is filled with a 0-value self-transfer; unowned holes are searched on every pass.
- **ChainPe first.** At most two x402 rows per relayer pass, after all ChainPe work, none while a ChainPe payment waits.
- **Slow.** After `X402_SETTLE_WAIT_S` (25 s from the start of the request, so settling, checking and the backend fit in a reverse proxy's 60 s) the answer is `settlement_pending` with the hash if it was sent; if it was not, the row is withdrawn under the same lock, so we will not send it later.
- **Gas.** Nothing that fails the simulation is sent. Limits: half of `RATE_LIMIT_PUBLIC_PER_MIN` calls per address (IPv6: /64) and per account, whatever keys it has; 10 settles per minute per payer (after the signature check); 3 open settlements per payer, 20 in total; per 24 h `X402_DAILY_PER_PAYER`, `X402_DAILY_PER_PAYEE` and `X402_DAILY_SETTLEMENTS` transactions (signed ones, not rows), counted and queued under one lock.

### Serving

Proxy and `requirePayment()` share one gate (`packages/sdk/src/provider.ts`). It re-reads the service per request, checks the payment, reserves
`(from, nonce)`, settles, then **verifies the transfer on chain itself** (receipt logs, confirmations, canonical block): a compromised
facilitator cannot make a provider serve for free. Only then the handler runs, and a 2xx uses the payment up. If the payer hung up while the payment settled, the handler does not run and the payment stays usable. `settlement_pending` is 503 + `Retry-After` + `PAYMENT-RESPONSE`, never a new offer: a second signature could be a second payment. All gates on one store file share their state.

## What an x402 payment gets, and what it does not

| | ChainPe payment | x402 payment |
|---|---|---|
| Gasless for the payer, exact price, 3 confirmations before serving, served once | yes | yes |
| On-chain ChainPe receipt linked to a request and a service | yes | **no**: a token transfer; the link to the service is the facilitator's table |
| PaymentPolicy caps, allowlist, session key, owner approval | yes (`viaPolicy`) | **no**: the payer key signs alone; limits are whatever the client library has |
| Escrow, evidence, validator, dispute, refund | escrow mode | **no refund path**; a provider may only send money back by hand |
| ERC-8004 feedback eligibility, trust weight | yes | **none** in model v2 |
| Who can pay | any client with the ChainPe SDK | any x402 v2 client with an EOA |

The transfer is still an ordinary tUSD8 transfer, so the indexer's funding graph sees it like any other inbound transfer.
The MCP server and the Concierge never use x402.

## Consequences and accepted limits

- **Bearer payload.** Until the first 2xx, whoever holds the payload (after the transfer is mined: anyone who reads the calldata) can present it. While the payer's request is being settled the key is reserved, so the window is a failed first answer. x402 has this property by design.
- **Failed answers.** When the backend fails, the same `PAYMENT-SIGNATURE` can be sent again without paying again. If the provider changed price, `payTo` or paused in between, the gate refuses it, and there is no refund path.
- **Provider's own payTo elsewhere.** If the same `payTo` also sells through another x402 seller at the same price, a transfer made there can be presented here while it is in the last 2000 blocks. Use a separate `payTo`.
- **A settled payment can be presented for 24 h after its `validBefore`** (a retry after a failed answer); then `chainpe_redeem_window_over`.
- **Limits are per address and per wallet, and both are cheap.** A stranger with many payer wallets and several registered services can still use up the day's `X402_DAILY_SETTLEMENTS`; that stops x402 until the next day, not ChainPe payments. The switch and the limits are the answer, not a proof of personhood.
- **The served-once store is local** (one process per service), as for ChainPe payments.
- **EOA payers only.** ERC-1271/6492 signatures are refused: a contract's answer can change between simulation and block and burn gas.
- **A payer can still waste gas** by emptying the wallet between the simulation and the block; the limits above bound it.
- **Generic clients must allow tUSD8**: for `@x402/fetch` 2.33.0 it is not a default asset (`spendControls.allowedAssets`).
- No CORS headers on paid routes, so browser clients on another origin cannot pay; x402 v1 (`X-PAYMENT`), Permit2 and the `escrow` flow are not supported.

## Alternatives

- **(B) Accept the payload in a ChainPe contract.** Not possible with the frozen contracts; a v3 entry point could (KNOWN_LIMITS L-10).
- **The payee is a forwarding contract that writes a receipt.** A new contract, so the same freeze, and the money would pass through ChainPe.
- **Flow `authorization` (serve, then settle).** Breaks "never serve before the payment is confirmed".
- **Use `@x402/core` on the server.** It would add a runtime dependency for a few type checks, and its facilitator signs in-process; our API holds no key. The libraries are dev dependencies, used by E2E-15 as the independent client.
