#!/usr/bin/env bash
# serve the market from THIS machine (provider keys never leave it): the backends (services/market-agents), one `chainpe start`
# payment proxy per service, and an SSH reverse tunnel so nginx on the VPS can reach them at https://<host>/market/v3/<name>.
# The market answers only while this script runs. Stop with Ctrl-C. Keystore copies + served-once stores: ~/.chainpe-aevum/market-v3 (0700).
# bash scripts/start-market.sh # agent ids come from contracts/deployments/team-agents.json
# Replaces run-market.sh, which belongs to the earlier contracts. Other ports and another state folder, so both can run at once.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); cd "$ROOT"
API=${CHAINPE_API_URL:-https://aevum.189-72-154-215.sslip.io/v1}
VPS=${VPS:-root@srv2163833.hstgr.cloud}
PW=${FOUNDRY_PW:-$HOME/.foundry/chainpe-aevum.password}
H=$HOME/.chainpe-aevum/market-v3; umask 077; mkdir -p "$H"
PIDS=(); cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; rm -f "$H"/*/apikey; }
trap cleanup EXIT INT TERM
# keystore letter | service | port (nginx on the VPS maps /market/v3/<service> to the same port)
SERVICES="c|summarize|8831
d|translate|8832
e|sentiment|8833
f|price-feed|8834
g|research|8835
h|evil-translator|8836
h|evil-premium|8837"
home() { # letter agentId: CLI home with the encrypted keystore (plus its address) and a fresh API key (SIWE)
  local k=chainpe-market-$1 d=$H/$1 a msg sig ck
  mkdir -p "$d/keys"; a=$(cast wallet address --account "$k" --password-file "$PW")
  jq --arg a "$(echo "${a#0x}" | tr 'A-F' 'a-f')" '. + {address: $a}' "$HOME/.foundry/keystores/$k" > "$d/keys/$k.json"
  printf '{"network":"aevum-testnet","agentId":"%s"}\n' "$2" > "$d/config.json"
  ck=$(mktemp); msg=$(curl -sf -X POST "$API/auth/nonce" -H 'content-type: application/json' -d "{\"address\":\"$a\"}" | jq -r .message)
  sig=$(cast wallet sign --account "$k" --password-file "$PW" "$msg")
  curl -sf -c "$ck" -X POST "$API/auth/verify" -H 'content-type: application/json' -d "$(jq -n --arg m "$msg" --arg s "$sig" '{message:$m,signature:$s}')" > /dev/null
  curl -sf -b "$ck" -X POST "$API/keys" -H 'content-type: application/json' -d '{"name":"market-proxy","scopes":["read","intents:write","evidence:write"]}' | jq -r .key > "$d/apikey"
  rm -f "$ck"
}
PORT=8791 npx tsx services/market-agents/src/main.ts & PIDS+=($!)
LIST=$(curl -sf "$API/services?limit=50"); R=(); LAST=""
while IFS='|' read -r l name port; do
  [ "$l" = "$LAST" ] || { id=$(npx tsx scripts/team-agents.ts "$l" < /dev/null); home "$l" "$id"; }; LAST=$l
  sid=$(echo "$LIST" | jq -r --arg i "$id" --arg n "$name" '.data[] | select(.agentId == $i and .name == $n) | .serviceId')
  [ -n "$sid" ] || { echo "no listing for $name (agent $id)"; exit 1; }
  CHAINPE_HOME="$H/$l" CHAINPE_NETWORK=aevum-testnet CHAINPE_API_URL="$API" CHAINPE_KEY_SOURCE=keystore CHAINPE_KEY_PASSPHRASE="$(cat "$PW")" \
    CHAINPE_API_KEY="$(cat "$H/$l/apikey")" node packages/cli/bin/chainpe.mjs --key "chainpe-market-$l" start --target "http://127.0.0.1:8791/$name" --service "$sid" --port "$port" &
  PIDS+=($!); R+=(-R "127.0.0.1:$port:127.0.0.1:$port")
done <<< "$SERVICES"
sleep 8; echo "market: backends + 7 proxies up, opening the tunnel"
while true; do ssh -N -o BatchMode=yes -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes "${R[@]}" "$VPS" || true; echo "tunnel closed, reconnecting in 5 s"; sleep 5; done
