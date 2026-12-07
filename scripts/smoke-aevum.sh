#!/usr/bin/env bash
# Aevum testnet smoke, one command, against the HOSTED stack:
#
#   bash scripts/smoke-aevum.sh                      # writes reports/smoke-<local date>.md (+ screenshots next to it)
#   bash scripts/smoke-aevum.sh --evidence <file>    # another evidence file
#
# Steps: 1 chainpe doctor · 2 E2E-02 direct 0.05 via the relayer (confirm SATISFIED, feedback) · 3 E2E-01 (testnet form) escrow 0.05
# with the ChainPe validator, consumer confirm, feedback, ScoreCommitted + /trust onchain.fresh · 4 E2E-06 (a) OverPerTxCap and
# (d) SessionInactive in pre-flight (previewPay), no tUSD8 spent · 5 explorer: every contract verified, every smoke tx with events ·
# 6 the hosted dashboard at 375 px (Playwright + screenshots).
# Cost per run: 0.10 tUSD8 from chainpe-payer to our own chainpe-provider (recycle it back when the payer runs low) + tQDAY gas.
#
# Needs: Foundry keystores chainpe-payer, chainpe-market-c, chainpe-provider (its agent id: contracts/deployments/team-agents.json) and the password files below; `cast`,
# `jq`, `curl`, node + npm ci done; SSH key access to the VPS (the provider proxy runs HERE and is reached through a reverse tunnel,
# so the provider key never leaves this machine); the provider services `first-payment` (DIRECT) and `research-validated` (ESCROW,
# validator) exist.
# Env (defaults): SMOKE_URL=https://aevum.189-72-154-215.sslip.io  SMOKE_VPS=root@srv2163833.hstgr.cloud
#   FOUNDRY_PW=~/.foundry/chainpe-aevum.password  PROVIDER_PW=~/.foundry/chainpe-provider.password
# Keys are decrypted only inside the CLI / cast processes; nothing here prints a key, a password or an API key.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SMOKE_URL=${SMOKE_URL:-https://aevum.189-72-154-215.sslip.io}
API="$SMOKE_URL/v1"
VPS=${SMOKE_VPS:-root@srv2163833.hstgr.cloud}
FOUNDRY_PW=${FOUNDRY_PW:-$HOME/.foundry/chainpe-aevum.password}
PROVIDER_PW=${PROVIDER_PW:-$HOME/.foundry/chainpe-provider.password}
DATE=$(date +%F)   # the owner's calendar date (file names); timestamps inside are UTC
mkdir -p "$ROOT/reports"
EVIDENCE="$ROOT/reports/smoke-$DATE.md"
[ "${1:-}" = --evidence ] && EVIDENCE=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
SHOTS="${EVIDENCE%.md}"
J="$ROOT/contracts/deployments/aevum-testnet.json"
RPC=$(cd "$ROOT" && npx tsx -e "import {getNetwork} from './packages/shared/src/index.ts'; console.log(getNetwork('aevum-testnet',{env:{},deployment:null}).rpcUrl)")
EXPLORER=$(cd "$ROOT" && npx tsx -e "import {getNetwork} from './packages/shared/src/index.ts'; console.log(getNetwork('aevum-testnet',{env:{},deployment:null}).explorerUrl)")
TOKEN=$(jq -r .token.address "$J")
AGENT=$(cd "$ROOT" && npx tsx scripts/team-agents.ts provider)
VALREG=$(jq -r .contracts.validationRegistry.proxy "$J")
PAYER=$(cast wallet address --account chainpe-payer --password-file "$FOUNDRY_PW")
# a session owner must own the buyer agent; the demo buyer belongs to the smart account, so this step uses market agent c
OWNER=$(cast wallet address --account chainpe-market-c --password-file "$FOUNDRY_PW")
W=$(mktemp -d); chmod 700 "$W"
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; rm -rf "$W"; }
trap cleanup EXIT

TXS=()       # every smoke tx, checked on the explorer in step 5
PASS=0; FAIL=0
md() { printf '%s\n' "$*" >> "$W/evidence.md"; }
ok() { PASS=$((PASS + 1)); md "- ✅ $*"; echo "ok   $*"; }
bad() { FAIL=$((FAIL + 1)); md "- ❌ $*"; echo "FAIL $*"; }
link() { echo "[${1:0:10}…${1: -4}]($EXPLORER/tx/$1)"; }
usd() { cast call "$TOKEN" 'balanceOf(address)(uint256)' "$1" -r "$RPC" | awk '{print $1}'; }

# ---- CLI homes: a keystore copy with its address (Foundry files have none), an agentId per role, an API key minted by SIWE
home() { # role keystore pwfile agentId
  local d="$W/$1"; mkdir -p "$d/keys"; chmod 700 "$d"
  local a; a=$(cast wallet address --account "$2" --password-file "$3")
  jq --arg a "$(echo "${a#0x}" | tr 'A-F' 'a-f')" '. + {address: $a}' "$HOME/.foundry/keystores/$2" > "$d/keys/$2.json"; chmod 600 "$d/keys/$2.json"
  printf '{"network":"aevum-testnet"%s}\n' "${4:+,\"agentId\":\"$4\"}" > "$d/config.json"
  local msg sig ck="$d/cookie"
  msg=$(curl -sf -X POST "$API/auth/nonce" -H 'content-type: application/json' -d "{\"address\":\"$a\"}" | jq -r .message)
  sig=$(cast wallet sign --account "$2" --password-file "$3" "$msg")
  curl -sf -c "$ck" -X POST "$API/auth/verify" -H 'content-type: application/json' -d "$(jq -n --arg m "$msg" --arg s "$sig" '{message:$m,signature:$s}')" > /dev/null
  (umask 077; curl -sf -b "$ck" -X POST "$API/keys" -H 'content-type: application/json' \
    -d '{"name":"smoke","scopes":["read","intents:write","evidence:write","services:write"]}' | jq -r .key > "$d/apikey")
  rm -f "$ck"
}
cli() { # role keystore pwfile args…
  local r=$1 k=$2 p=$3; shift 3
  (cd "$ROOT" && CHAINPE_HOME="$W/$r" CHAINPE_NETWORK=aevum-testnet CHAINPE_API_URL="$API" CHAINPE_KEY_SOURCE=keystore \
    CHAINPE_KEY_PASSPHRASE="$(cat "$p")" CHAINPE_API_KEY="$(cat "$W/$r/apikey")" node packages/cli/bin/chainpe.mjs --key "$k" --json "$@")
}
payer() { cli payer chainpe-payer "$FOUNDRY_PW" "$@"; }
provider() { cli provider chainpe-provider "$PROVIDER_PW" "$@"; }
owner() { cli owner chainpe-market-c "$FOUNDRY_PW" "$@"; }
waitfor() { # seconds description command…
  local end=$((SECONDS + $1)) what=$2; shift 2
  until "$@" > /dev/null 2>&1; do [ $SECONDS -ge $end ] && { echo "timeout: $what"; return 1; }; sleep 5; done
}

echo "smoke: $API, evidence $EVIDENCE"
home payer chainpe-payer "$FOUNDRY_PW"
home provider chainpe-provider "$PROVIDER_PW" "$AGENT"
home owner chainpe-market-c "$FOUNDRY_PW" "$(cd "$ROOT" && npx tsx scripts/team-agents.ts c)"
md "Run: $(date -u +%FT%TZ) · API \`$API\` · dashboard $SMOKE_URL · script \`bash scripts/smoke-aevum.sh\`"
md "Balances before: payer tUSD8 $(usd "$PAYER"), owner tUSD8 $(usd "$OWNER") (atomic, 6 decimals)"
md ""

# ---- 1 doctor
md "### 1. chainpe doctor (network \`aevum-testnet\`)"
provider doctor > "$W/doctor.json" || true
if jq -e '.data.checks | all(.ok)' "$W/doctor.json" > /dev/null; then ok "doctor: $(jq '.data.checks | length' "$W/doctor.json") checks green"
else bad "doctor: $(jq -c '[.data.checks[] | select(.ok|not) | .check]' "$W/doctor.json")"; fi
md '```json'; jq -c '.data.checks[]' "$W/doctor.json" >> "$W/evidence.md"; md '```'

# ---- 2 E2E-02 direct
md "### 2. E2E-02: direct 0.05 tUSD8 via the relayer"
SID_DIRECT=first-payment
payer --yes pay "$AGENT" --service "$SID_DIRECT" > "$W/e02.json"
R2=$(jq -r .data.requestId "$W/e02.json"); P2=$(jq -r .data.paymentId "$W/e02.json"); T2=$(jq -r .data.txHash "$W/e02.json")
TXS+=("$T2")
[ "$(jq -r .data.finality "$W/e02.json")" = confirmed ] && ok "PaymentSettled, confirmed: $(link "$T2") (payment \`$P2\`)" || bad "payment not confirmed: $(cat "$W/e02.json")"
C2=$(payer request confirm "$R2" | jq -r '.data.txHash // .data.tx // empty'); [ -n "$C2" ] && { TXS+=("$C2"); ok "confirmService(SATISFIED): $(link "$C2")"; } || bad "confirm failed"
F2=$(payer reputation give "$R2" 90 --comment "smoke $DATE E2E-02" | jq -r '.data.txHash // empty'); [ -n "$F2" ] && { TXS+=("$F2"); ok "feedback 90: $(link "$F2")"; } || bad "feedback failed"
feedback_counted() { curl -sf "$API/agents/$AGENT/feedback?limit=50" | jq -e --arg r "$1" '[.data[]? | select((.requestId // "") | ascii_downcase == ($r|ascii_downcase)) | select(.counted == true)] | length > 0'; }
waitfor 180 "feedback counted" feedback_counted "$R2" && ok "feedback indexed with counted = true" || bad "feedback not counted within 3 min"

# ---- 3 E2E-01 (testnet form)
md "### 3. E2E-01 (testnet form): escrow 0.05 with the ChainPe validator, confirm, feedback, ScoreCommitted, onchain.fresh"
SID_ESC=research-validated; PA=4411; PP=4412; VRH=""
for p in $PA $PP; do ! lsof -nP -t -iTCP:$p -sTCP:LISTEN > /dev/null || { echo "port $p is in use: stop that process first"; exit 1; }; done
SERVICE_ID=$(curl -sf "$API/agents/$AGENT/inspect" | jq -r --arg n "$SID_ESC" '[.services[] | select(.name == $n and .active)][0].serviceId')
(cd "$ROOT" && RESEARCH_AGENT_PORT=$PA RESEARCH_AGENT_PUBLIC_URL="$SMOKE_URL/providers/agent" exec node --import tsx examples/monetized-ai-agent/src/agent.ts > "$W/agent.log" 2>&1) & PIDS+=($!)
(cd "$ROOT" && CHAINPE_HOME="$W/provider" CHAINPE_NETWORK=aevum-testnet CHAINPE_API_URL="$API" CHAINPE_KEY_SOURCE=keystore \
  CHAINPE_KEY_PASSPHRASE="$(cat "$PROVIDER_PW")" CHAINPE_API_KEY="$(cat "$W/provider/apikey")" \
  exec node packages/cli/bin/chainpe.mjs --key chainpe-provider start --target "http://127.0.0.1:$PA" --service "$SERVICE_ID" --port $PP > "$W/proxy.log" 2>&1) & PIDS+=($!)
ssh -N -o BatchMode=yes -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -R 127.0.0.1:4401:127.0.0.1:$PA -R 127.0.0.1:4402:127.0.0.1:$PP "$VPS" > "$W/tunnel.log" 2>&1 & PIDS+=($!)
# the quote must name this run's service: a proxy left over from an earlier run also answers 402
proxy_up() { curl -s -i -X POST "$SMOKE_URL/providers/research" -H 'content-type: application/json' -d '{"question":"x"}' > "$W/quote"; head -1 "$W/quote" | grep -q 402 && grep -qi "$SERVICE_ID" "$W/quote"; }
waitfor 60 "public proxy 402" proxy_up && ok "provider proxy reachable at $SMOKE_URL/providers/research (402 + quote)" || { bad "proxy not reachable: nothing paid for this step"; exit 1; }
B0=$(usd "$PAYER")
payer --yes pay "$AGENT" --service "$SID_ESC" --mode escrow > "$W/e01.json"
R1=$(jq -r .data.requestId "$W/e01.json"); P1=$(jq -r .data.paymentId "$W/e01.json"); T1=$(jq -r .data.txHash "$W/e01.json"); TXS+=("$T1")
ok "EscrowFunded (relayed, $(jq -r .data.finality "$W/e01.json")): $(link "$T1") (payment \`$P1\`)"
H=$(curl -s -D - -o "$W/e01-body.json" -X POST "$SMOKE_URL/providers/research" -H 'content-type: application/json' \
  -H "X-ChainPe-Request-Id: $R1" -H "X-ChainPe-Payment-Id: $P1" -d '{"question":"What is ERC-8004 and how does its reputation registry work?"}')
echo "$H" | grep -q "200" && ok "proxy served once after confirmation; X-ChainPe-Evidence-Hash $(echo "$H" | grep -i x-chainpe-evidence-hash | awk '{print $2}' | tr -d '\r')" || bad "proxy call: $(echo "$H" | head -1)"
submitted() { curl -sf "$API/requests/$R1" | jq -e '.status == "submitted" and (.validationRequestHash // "") != ""'; }
waitfor 180 "submitCompletion" submitted && VRH=$(curl -sf "$API/requests/$R1" | jq -r .validationRequestHash) && ok "CompletionSubmitted, validationRequest \`$VRH\`" || bad "not submitted"
answered() { [ "$(cast call "$VALREG" 'getValidationStatus(bytes32)(address,uint256,uint8,bytes32,string,uint256)' "$VRH" -r "$RPC" | sed -n 4p)" != "0x0000000000000000000000000000000000000000000000000000000000000000" ]; }
if waitfor 600 "validator answer" answered; then
  VS=$(cast call "$VALREG" 'getValidationStatus(bytes32)(address,uint256,uint8,bytes32,string,uint256)' "$VRH" -r "$RPC")
  [ "$(echo "$VS" | sed -n 3p)" -ge 80 ] && ok "ValidationResponse $(echo "$VS" | sed -n 3p) from the hosted validator ($(echo "$VS" | sed -n 5p))" || bad "validator answered $(echo "$VS" | sed -n 3p) < 80"
else bad "no validator answer within 10 min"; fi
C1=$(payer request confirm "$R1" | jq -r '.data.txHash // .data.tx // empty'); [ -n "$C1" ] && { TXS+=("$C1"); ok "confirmCompletion → EscrowReleased(1): $(link "$C1")"; } || bad "confirm failed"
F1=$(payer reputation give "$R1" 90 --comment "smoke $DATE E2E-01" | jq -r '.data.txHash // empty'); [ -n "$F1" ] && { TXS+=("$F1"); ok "feedback 90: $(link "$F1")"; } || bad "feedback failed"
waitfor 180 "feedback counted" feedback_counted "$R1" && ok "feedback counted" || bad "feedback not counted within 3 min"
[ $((B0 - $(usd "$PAYER"))) -eq 50000 ] && ok "payer paid exactly 0.05 tUSD8 for E2E-01" || bad "payer balance moved by $((B0 - $(usd "$PAYER")))"
TC0=$(curl -sf "$API/trust/$AGENT" | jq -r '.onchain.committedTx // ""')
committed() { curl -sf "$API/trust/$AGENT" | jq -e --arg t "$TC0" '.onchain.fresh == true and (.onchain.committedTx // "") != $t'; }
if waitfor 900 "ScoreCommitted for agent $AGENT" committed; then
  TC=$(curl -sf "$API/trust/$AGENT" | jq -r .onchain.committedTx); TXS+=("$TC")
  ok "ScoreCommitted for agent $AGENT after the job: $(link "$TC"); /trust/$AGENT onchain.fresh = true, score $(curl -sf "$API/trust/$AGENT" | jq -r '"\(.score)/\(.confidence)"')"
else bad "no new ScoreCommitted for agent $AGENT within 15 min (commit cadence 300 s)"; fi
for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done; PIDS=()

# ---- 4 E2E-06 (a)/(d), pre-flight only
md "### 4. E2E-06 (a) and (d): refused in pre-flight (previewPay), no tUSD8 spent"
O0=$(usd "$OWNER")
owner --yes policy session create --max-tx 0.1 --daily 0.2 --total 0.3 --expires 1h --feedback-gas 0 --name "smoke-$DATE-$RANDOM" > "$W/sess.json"
SK=$(jq -r '.data.sessionKey // .data.key // empty' "$W/sess.json"); ST=$(jq -r '.data.txHash // empty' "$W/sess.json"); [ -n "$ST" ] && TXS+=("$ST")
[ -n "$SK" ] && ok "smoke session \`$SK\` (max 0.1/tx): $(link "$ST")" || bad "session create: $(cat "$W/sess.json")"
A=$(owner policy evaluate --session "$SK" --agent "$AGENT" --amount 0.15)
[ "$(echo "$A" | jq -r '.data.reason')" = OverPerTxCap ] && ok "(a) 0.15 > maxPerTx 0.1 → OverPerTxCap, nothing sent" || bad "(a) $(echo "$A" | jq -c .)"
RV=$(owner --yes policy session revoke "$SK" | jq -r '.data.txHash // empty'); [ -n "$RV" ] && { TXS+=("$RV"); ok "session revoked: $(link "$RV")"; } || bad "revoke failed"
D=$(owner policy evaluate --session "$SK" --agent "$AGENT" --amount 0.05)
[ "$(echo "$D" | jq -r '.data.reason')" = SessionInactive ] && ok "(d) revoked session → SessionInactive, nothing sent" || bad "(d) $(echo "$D" | jq -c .)"
[ "$(usd "$OWNER")" = "$O0" ] && ok "owner tUSD8 unchanged ($O0)" || bad "owner tUSD8 changed"

# ---- 5 explorer
md "### 5. Explorer ($EXPLORER)"
(cd "$ROOT" && npx tsx contracts/script/record-verification.ts --check) > "$W/verify.txt" 2>&1 && ok "$(tail -1 "$W/verify.txt") (+ bootstrap)" || bad "verification: $(tail -3 "$W/verify.txt")"
for t in "${TXS[@]}"; do
  n=$(curl -sf "$EXPLORER/api/v2/transactions/$t/logs" | jq '.items | length' 2>/dev/null || echo 0)
  s=$(curl -sf "$EXPLORER/api/v2/transactions/$t" | jq -r '.status // "?"' 2>/dev/null || echo "?")
  [ "$s" = ok ] && [ "${n:-0}" -gt 0 ] && ok "$(link "$t"): status ok, $n events" || bad "$(link "$t"): status $s, ${n:-0} events (the explorer may lag; re-check)"
done

# ---- 6 dashboard on a phone
md "### 6. Dashboard at 375 px ($SMOKE_URL)"
mkdir -p "$SHOTS"
if (cd "$ROOT/apps/dashboard" && DASHBOARD_URL="$SMOKE_URL" SMOKE_PAYMENT_ID="$P1" SMOKE_SCREENSHOT_DIR="$SHOTS" \
  npx playwright test -c playwright.hosted.config.ts > "$W/pw.txt" 2>&1); then ok "Playwright phone-375: $(grep -Eo '[0-9]+ passed' "$W/pw.txt")"
else bad "Playwright: $(grep -E 'passed|failed' "$W/pw.txt" | tr '\n' ' ')"; fi
for f in "$SHOTS"/*.png; do md "  - ![$(basename "$f")]($(basename "$SHOTS")/$(basename "$f"))"; done

md ""
md "Balances after: payer tUSD8 $(usd "$PAYER"), owner tUSD8 $(usd "$OWNER")."
md "**Result: $PASS passed, $FAIL failed.**"
{ printf '\n## Smoke run %s (%s passed, %s failed)\n\n' "$(date -u +%FT%TZ)" "$PASS" "$FAIL"; cat "$W/evidence.md"; } >> "$EVIDENCE"
echo "smoke: $PASS passed, $FAIL failed → $EVIDENCE"
[ "$FAIL" -eq 0 ]
