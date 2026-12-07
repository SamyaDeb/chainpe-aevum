#!/usr/bin/env bash
# npm run dev:chain (M3 task A5): local anvil (--hardfork shanghai, --block-time 1) with MockFiatToken + ERC-8004 + ChainPe deployed by
# the same forge scripts and write-deployment.mjs steps as contracts/script/rehearse-m2.sh. Writes contracts/deployments/local.json
# (git-ignored; §7 format with deployedAtBlock) and keeps anvil running until Ctrl-C.
#
# No private key is used: anvil's dev accounts are unlocked and the deploy runs with `--unlocked --sender <eth_accounts[0]>`.
# Options: --port <8545> --block-time <1> --out <file> --verbose     (env DEV_CHAIN_PORT also sets the port)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v anvil >/dev/null || { echo "anvil not found: install Foundry v1.5.1" >&2; exit 2; }
command -v forge >/dev/null || { echo "forge not found: install Foundry v1.5.1" >&2; exit 2; }
cd "$ROOT"
[[ -d contracts/lib/forge-std ]] || npm run contracts:deps
exec npx tsx packages/devkit/src/dev-chain-cli.ts "$@"
