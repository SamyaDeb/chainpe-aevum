# examples/monetized-ai-agent

> **TESTNET / LOCAL ONLY.** This example runs on a local anvil chain (default) or on QDay Aevum **testnet**. tUSD8 has no value.
> Never use a real key or a key that holds mainnet funds: create throwaway keys with `chainpe keys new`.

An **existing, ordinary HTTP research agent** ([src/agent.ts](src/agent.ts): `POST /research {"question"}` →
`{question, answer, sources:[urls]}`; it knows nothing about ChainPe) sold per request through the provider proxy **`chainpe start`**:

```
consumer ──POST /research──▶ chainpe start (:4402) ──only paid + confirmed──▶ research agent (:8080)
            ◀── 402 + quote                │
            pays escrow (0.5 tUSD8) ───────┤ checks: payment confirmed (3 blocks), escrow FUNDED, right service/price, not served yet
            ◀── 200 brief + X-ChainPe-Evidence-Hash   uploads evidence, sends submitCompletion
```

Setup (once, [src/setup.ts](src/setup.ts), SDK): register the agent (ERC-8004) and publish a `research` service at **0.5 tUSD8,
escrow, completion 10 m, review 2 m** whose endpoint is the proxy. Run ([src/start.ts](src/start.ts)): the agent plus `chainpe start`
through the CLI's public `run()` entry. Guide: [docs/PROVIDERS.md](../../docs/PROVIDERS.md).

## Prerequisites

- Node ≥ 22.12 and `npm install` at the repo root (the examples are npm workspaces; nothing else to install)
- Docker running (Postgres for the local stack), Foundry (`anvil`, `forge`) v1.5.1 on the PATH

## Run it locally (≈ 10 minutes, most of it the first `stack:local`)

**Terminal 1: the local stack** (anvil + every contract + MockFiatToken, Postgres, API, indexer, relayer, trust worker, validator).
Keep it running; Ctrl-C stops it.

```sh
npm run stack:local
# … local stack up (chain 31337, confirmations 3) — local only, never Aevum
# env file: .chainpe-local.env
```

**Terminal 2: the provider.** From the repo root:

```sh
set -a; . ./.chainpe-local.env; set +a          # CHAINPE_NETWORK=local, LOCAL_RPC_URL, CHAINPE_DEPLOYMENT_FILE, CHAINPE_API_URL, …
export CHAINPE_KEY_PASSPHRASE='choose-a-local-passphrase'   # ≥ 8 characters; encrypts the keystore in ~/.chainpe-aevum/keys
export CHAINPE_KEY=provider

npx chainpe keys new provider                    # Created key "provider": 0x…
curl -s -X POST "$CHAINPE_LOCAL_FAUCET_URL" -H 'content-type: application/json' \
  -d "{\"address\":\"$(npx chainpe keys export-address provider)\"}"
# {"address":"0x…","native":"10","tusd8":"5"}

npm run setup -w @chainpe-aevum/example-monetized-ai-agent
npm start -w @chainpe-aevum/example-monetized-ai-agent
```

Expected output of `setup` (ids differ):

```
network Local anvil (shanghai) (chain 31337) · provider 0x6D20…566E
gas balance 10 ETH
✓ registered agent #1 (registration file names the agent)
✓ published "research" (0.5 tUSD8, escrow, completion 10m, review 2m) · tx 0x9280…4660
✓ indexed: discoverable at GET http://127.0.0.1:56196/v1/services?q=research
state: ~/.chainpe-aevum/examples/monetized-ai-agent.json
agentId 1
serviceId 0x64aa…8526
endpoint http://127.0.0.1:4402/research
```

and of `start`:

```
[research-agent] started http://127.0.0.1:8080
proxy listening on http://127.0.0.1:4402 → http://127.0.0.1:8080
ready: POST http://127.0.0.1:4402/research is paid (service 0x64aa…8526); Ctrl-C to stop
```

**Terminal 3: check it is paid.**

```sh
curl -si -X POST http://127.0.0.1:4402/research -H 'content-type: application/json' -d '{"question":"free?"}' | head -1
# HTTP/1.1 402 Payment Required        (the body is the quote: amountAtomic "500000" = 0.5 tUSD8, serviceId, token, modes)
```

Now buy a brief from it with the consumer agent: [../agent-to-agent-payment](../agent-to-agent-payment/README.md). When it runs, terminal 2
prints `[research-agent] POST /research #1 → 200 (3 sources)`: the agent was reached once, after the escrow was funded and confirmed.

`setup` is idempotent: it reuses the agent and service saved in `$CHAINPE_HOME/examples/monetized-ai-agent.json` while they are valid on
the current deployment (a restarted local stack is a new deployment, so it registers again).

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `CHAINPE_NETWORK` | (required) | `local` or `aevum-testnet`; resolved by `getNetwork` from `@chainpe-aevum/shared` |
| `CHAINPE_API_URL` | (required) | ChainPe API base URL (…/v1) |
| `LOCAL_RPC_URL`, `CHAINPE_DEPLOYMENT_FILE`, `CHAINPE_CONFIRMATIONS` | from `.chainpe-local.env` | local chain only |
| `CHAINPE_KEY` / `CHAINPE_KEY_PASSPHRASE` | `provider` / (required) | keystore key in `$CHAINPE_HOME/keys` (`CHAINPE_HOME` default `~/.chainpe-aevum`) |
| `CHAINPE_PRIVATE_KEY` | — | **CI only**: raw provider key instead of the keystore (a warning is printed; the key never is) |
| `CHAINPE_PROXY_PORT` | `4402` | port of `chainpe start`; `setup` publishes `http://127.0.0.1:<port>/research` |
| `PROVIDER_ENDPOINT` | — | publish another public URL for the proxy (e.g. behind a tunnel or TLS) |
| `RESEARCH_AGENT_PORT` | `8080` | port of the research agent started by `npm start` |
| `ANTHROPIC_API_KEY` | — | with a key, Claude writes the answer from the agent's notes; without one (or if the call fails) the note is the answer |
| `RESEARCH_AGENT_MODEL` | `claude-haiku-5-5` | the model |
| `RESEARCH_AGENT_URL` | — | proxy an agent that already runs (`npm run agent` in another terminal) |
| `CHAINPE_SERVICE_ID` | from setup | sell another service id |

The same thing with the CLI only: `npx chainpe agent register …` and `npx chainpe service publish --name research --price 0.5
--category research --mode escrow --endpoint http://127.0.0.1:4402/research --completion 10m --review 2m`, then
`CHAINPE_API_KEY=<key> npx chainpe start --target http://127.0.0.1:8080 --service <serviceId>`. The scripts here add the API key
(SIWE sign-in → `POST /keys`); `agent register` already sets the final registration file that names the new agent.

## On Aevum testnet

ChainPe is deployed on Aevum testnet: contract addresses are in the [README address table](../../README.md#testnet-addresses)
(generated from `contracts/deployments/aevum-testnet.json`) and the live API is `https://aevum.189-72-154-215.sslip.io/v1`.

Same commands with `CHAINPE_NETWORK=aevum-testnet` (or `--network aevum-testnet` for the CLI), `CHAINPE_API_URL=https://aevum.189-72-154-215.sslip.io/v1`,
and no `.chainpe-local.env`. Fund the provider key at the faucet (`npx chainpe faucet` prints the link: tQDAY for gas). This
**spends faucet funds** and is **not run by CI**. The proxy must be reachable by consumers: publish a public `PROVIDER_ENDPOINT`.

**UNVERIFIED:** this example has not been run by hand against the testnet deployment yet. To verify: run the steps above with the
testnet env, then `npx chainpe agent inspect <agentId> --network aevum-testnet` must show the agent with `registered` and the service listed.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `CHAINPE_NETWORK is not set` | load the env file: `set -a; . ./.chainpe-local.env; set +a` (the local stack must be running) |
| `CHAINPE_KEY_PASSPHRASE is not set` / `WRONG_PASSPHRASE` | export the passphrase you used for `chainpe keys new` |
| `no key "provider"` | `npx chainpe keys new provider` (same `CHAINPE_HOME`) |
| `has no ETH for gas` | run the faucet `curl` again (local) or claim at the testnet faucet |
| `EADDRINUSE` on 8080 / 4402 | set `RESEARCH_AGENT_PORT` / `CHAINPE_PROXY_PORT` (then run `setup` again so the endpoint matches) |
| `timed out … the service to be indexed` | the local stack is not running or was restarted: restart it, reload the env file, run `setup` |
| proxy answers 402 after paying | the payment is not `confirmed` yet (3 blocks); the SDK waits for it, raw clients must too |
| `fetch failed` | `CHAINPE_API_URL` points at a stack that is gone: reload `.chainpe-local.env` |

CI runs this example and the consumer together: `scripts/e2e/scenarios/examples-smoke.e2e.ts`.
