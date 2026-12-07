#!/usr/bin/env bash
# runbook step 9d: re-publish the provider agent's smoke services (`first-payment` DIRECT, `research-validated` ESCROW + validator) on the
# CURRENT ServiceRegistry after a ChainPe redeploy. Same agent, same name → same serviceId. Parameters are the v1 ones
# (read from the v1 registry with getService).
#
#   bash scripts/republish-smoke-services.sh          # dry run: shows what would be published and whether it already is
#   bash scripts/republish-smoke-services.sh --send   # publishes the missing ones (gas only, from chainpe-provider)
#
# Needs: the hosted API on the new addresses (step 9), keystore chainpe-provider + ~/.foundry/chainpe-provider.password, cast, jq.
# No key or password is printed; the API key minted by SIWE lives in a temp dir that is deleted on exit.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
API=${CHAINPE_API_URL:-https://aevum.189-72-154-215.sslip.io/v1}
RPC=https://rpc-test.qday.info
PROVIDER_PW=${PROVIDER_PW:-$HOME/.foundry/chainpe-provider.password}
VALIDATOR=0x579114Be4F9A4b75f7CCbC54814A430B9A2Ea53F
AGENT=$(cd "$ROOT" && npx tsx scripts/team-agents.ts provider)
SITE=${CHAINPE_SITE_URL:-https://aevum.189-72-154-215.sslip.io}
SEND=0; [ "${1:-}" = --send ] && SEND=1
SR=$(node -p "require('$ROOT/contracts/deployments/aevum-testnet.json').contracts.serviceRegistry.address")
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT; chmod 700 "$W"

on_registry() { # agentId name → 0/1
  local id; id=$(cast keccak "$(cast abi-encode 'f(uint256,bytes32)' "$1" "$(cast keccak "$2")")")
  local n; n=$(cast call "$SR" 'getService(bytes32)((uint256,address,address,uint256,bytes32,uint8,address,uint8,uint32,uint32,bool,uint32,uint64,string,string,string,bytes32))' "$id" --rpc-url "$RPC" | sed -E 's/.*, "([^"]*)", "[^"]*", "[^"]*", 0x[0-9a-f]+\)$/\1/')
  [ "$n" = "$2" ]
}

echo "ServiceRegistry $SR (from contracts/deployments/aevum-testnet.json), API $API"
TODO=()
for n in first-payment research-validated; do
  if on_registry "$AGENT" "$n"; then echo "  $n: already published"; else echo "  $n: to publish"; TODO+=("$n"); fi
done
[ ${#TODO[@]} -eq 0 ] && exit 0
[ $SEND -eq 0 ] && { echo "DRY RUN: nothing signed or sent. Re-run with --send."; exit 0; }

# CLI home for the provider agent (address + agentId + an API key from SIWE), as in scripts/smoke-aevum.sh
mkdir -p "$W/keys"
A=$(cast wallet address --account chainpe-provider --password-file "$PROVIDER_PW")
jq --arg a "$(echo "${A#0x}" | tr 'A-F' 'a-f')" '. + {address: $a}' "$HOME/.foundry/keystores/chainpe-provider" > "$W/keys/chainpe-provider.json"
chmod 600 "$W/keys/chainpe-provider.json"
printf '{"network":"aevum-testnet","agentId":"%s"}\n' "$AGENT" > "$W/config.json"
MSG=$(curl -sf -X POST "$API/auth/nonce" -H 'content-type: application/json' -d "{\"address\":\"$A\"}" | jq -r .message)
SIG=$(cast wallet sign --account chainpe-provider --password-file "$PROVIDER_PW" "$MSG")
curl -sf -c "$W/ck" -X POST "$API/auth/verify" -H 'content-type: application/json' \
  -d "$(jq -n --arg m "$MSG" --arg s "$SIG" '{message:$m,signature:$s}')" > /dev/null
(umask 077; curl -sf -b "$W/ck" -X POST "$API/keys" -H 'content-type: application/json' \
  -d '{"name":"republish","scopes":["read","services:write"]}' | jq -r .key > "$W/apikey")
cli() { (cd "$ROOT" && CHAINPE_HOME="$W" CHAINPE_NETWORK=aevum-testnet CHAINPE_API_URL="$API" CHAINPE_KEY_SOURCE=keystore \
  CHAINPE_KEY_PASSPHRASE="$(cat "$PROVIDER_PW")" CHAINPE_API_KEY="$(cat "$W/apikey")" node packages/cli/bin/chainpe.mjs --key chainpe-provider --json "$@"); }

for n in "${TODO[@]}"; do
  case $n in
    first-payment) cli service publish --name first-payment --price 0.05 --category demo --mode direct \
      --endpoint https://chainpe-aevum.example/first-payment/echo --completion 10m --review 2m | jq -c '.data // .' ;;
    research-validated) cli service publish --name research-validated --price 0.05 --category research --mode escrow \
      --endpoint "$SITE/providers/research" --completion 10m --review 30m \
      --validator "$VALIDATOR" --min-validation 80 | jq -c '.data // .' ;;
  esac
done
