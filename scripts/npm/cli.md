# @yourscope/cli

Sell an HTTP API to AI agents with one command. ChainPe on QDay Aevum (**testnet**, chain 44005). Node 22 or later.

```sh
npm install -g @yourscope/cli          # or: npx @yourscope/cli <command>
chainpe wrap http://localhost:3000/summarize --dry-run
```

`--dry-run` only prints the plan. To do it, give your API a public https address that leads to the **ChainPe proxy** (port 4402 on your
computer), not to your API, for example with a tunnel. Then:

```sh
chainpe wrap http://localhost:3000/summarize \
  --public-url https://my-tunnel.example --price 0.01 --category summarization
```

It creates an encrypted key, signs you in, registers your agent (ERC-8004), publishes the service and starts the proxy. It asks for what you
leave out. The first run stops and shows your address when the key has no tQDAY for gas: get some free at <https://faucet.qday.info/en>, then
run the same command again. It always continues where it stopped, and later starts the same service again.

Your API does not change. A call without payment gets `402 Payment Required` with the price; a paid call is forwarded after the payment is
confirmed on chain. The service is sold only while the proxy runs.

Other commands: `chainpe login` / `logout`, `chainpe discover`, `chainpe pay`, `chainpe doctor`, `chainpe --help`.

Settings (all optional): `CHAINPE_KEY_PASSPHRASE` (otherwise `init`, `login` and `wrap` ask), `CHAINPE_HOME` (default `~/.chainpe-aevum`),
`CHAINPE_API_URL`, `CHAINPE_API_KEY`. There is no command that prints a private key.

Testnet only: tUSD8 and tQDAY have no value. MIT licence.
