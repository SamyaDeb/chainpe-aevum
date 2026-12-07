#!/usr/bin/env bash
# M2 deployment rehearsal on a LOCAL anvil or an anvil FORK of Aevum. Never touches a real network.
#
#   bash contracts/script/rehearse-m2.sh local          # plain anvil (chain 31337), MockFiatToken as the token
#   bash contracts/script/rehearse-m2.sh fork           # anvil --fork-url https://rpc-test.qday.info (chain 44005), real tUSD8 bytecode
#
# bash contracts/script/rehearse-m2.sh fork-qday # the fork, on the identity registry already on Aevum (packages/shared infra.identityRegistry)
#
# What it does, all inside a fresh temp dir that is deleted at the end:
#   1. starts anvil (shanghai, 1 s blocks) on a free port;
#   2. creates three THROWAWAY keystores (deployer, provider, payer) with a random password (never printed);
#   3. funds them with anvil-only RPCs (anvil_setBalance; on the fork tUSD8 is minted by impersonating the token's masterMinter);
#   4. DeployErc8004 -> write-deployment --stage erc8004 -> DeployChainPe -> write-deployment --stage full -> postcheck;
#   5. m2-escrow-e2e.ts --send: escrow A funded by EIP-3009 -> submitCompletion -> confirmCompletion; escrow B -> refundExpired;
# 6. first-payment.ts --send (ported in M3): a DIRECT service + settleWithAuthorization on the same deployment;
# 7. TrustScoreRegistry with a separate throwaway SCORER keystore: model v1 registered, commitScore,
#      commitScores(50) gas (fresh agents and updates), a StaleCommitment replay and a 51-entry batch rejected;
# 7b. rating, validation request + response and a score for the registered agent;
# 8. PaymentPolicy (deployed by DeployChainPe, checked by postcheck): m5-policy-e2e.ts --send with throwaway OWNER and
#      SESSION keystores (the session key has no gas and only signs): gasless deposit, session, DIRECT pay, owner-approved ESCROW pay,
#      session-signed confirmEscrow, OverDailyCap preview, refundExpired + claimRefund, withdraw, I-3.
# Addresses come from packages/shared (token, CREATE2 deployer) and from the deployment file the scripts write.
# The fork's tx hashes exist only on the fork. Output: a log in the temp dir (path printed), copied to $REHEARSAL_LOG if set.
set -euo pipefail

MODE="${1:-}"
[[ "$MODE" == "local" || "$MODE" == "fork" || "$MODE" == "fork-qday" ]] || { echo "usage: $0 local|fork|fork-qday" >&2; exit 2; }
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
C="$ROOT/contracts"
TMP="$(mktemp -d "${REHEARSAL_TMP:-${TMPDIR:-/tmp}}/chainpe-m2-$MODE-XXXXXX")"
PORT="${REHEARSAL_PORT:-$((8600 + RANDOM % 300))}"
RPC="http://127.0.0.1:$PORT"
LOG="$TMP/rehearsal.log"
ANVIL_PID=""
cleanup() {
  [[ -n "$ANVIL_PID" ]] && kill "$ANVIL_PID" 2>/dev/null || true
  if [[ -n "${REHEARSAL_LOG:-}" && -f "$LOG" ]]; then cp "$LOG" "$REHEARSAL_LOG"; fi
  rm -rf "$TMP"
}
trap cleanup EXIT
say() { echo "$*" | tee -a "$LOG"; }

NETWORK=local
NET_CHAIN=31337
ANVIL_ARGS=(--hardfork shanghai --port "$PORT" --block-time 1 --silent)
if [[ "$MODE" != "local" ]]; then
  NETWORK=aevum-testnet
  NET_CHAIN=44005
  FORK_URL="$(cd "$ROOT" && npx tsx -e "import {getNetwork} from './packages/shared/src/index.ts'; console.log(getNetwork('aevum-testnet',{env:{},deployment:null}).rpcUrl)")"
  ANVIL_ARGS+=(--fork-url "$FORK_URL")
fi
shared() { (cd "$ROOT" && npx tsx -e "import {getNetwork,paymentToken} from './packages/shared/src/index.ts'; const c=getNetwork('$NETWORK',{env:{},deployment:$1}); console.log($2)"); }
CREATE2="$(shared "{network:'$NETWORK',chainId:$NET_CHAIN,token:{address:'0x0000000000000000000000000000000000000001'}}" 'c.infra.create2Deployer' | tail -1)"

EXISTING_ID=""; SALT=v1
if [[ "$MODE" == "fork-qday" ]]; then
  EXISTING_ID="$(shared null 'c.infra.identityRegistry' | tail -1)"; SALT="rehearsal"
  [[ "$EXISTING_ID" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "no infra.identityRegistry in packages/shared" >&2; exit 1; }
fi

say "== M2 rehearsal ($MODE) $(date -u +%Y-%m-%dT%H:%M:%SZ), anvil $(anvil --version | head -1)"
anvil "${ANVIL_ARGS[@]}" >"$TMP/anvil.out" 2>&1 &
ANVIL_PID=$!
for _ in $(seq 1 60); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
CHAIN_ID="$(cast chain-id --rpc-url "$RPC")"
say "anvil $RPC chain $CHAIN_ID block $(cast block-number --rpc-url "$RPC"); CREATE2 deployer (packages/shared) $CREATE2 has code: $([[ "$(cast code "$CREATE2" --rpc-url "$RPC")" != "0x" ]] && echo yes || echo NO)"

# ---- throwaway keystores (password random, kept in the temp dir, never printed)
mkdir -p "$TMP/keys"
head -c 32 /dev/urandom | base64 >"$TMP/keys/pw"
for who in deployer provider payer scorer owner session pauser arbiter; do
  cast wallet new "$TMP/keys" "$who" --unsafe-password "$(cat "$TMP/keys/pw")" >/dev/null
done
signer() { echo "--keystore $TMP/keys/$1 --password-file $TMP/keys/pw"; }
addr() { cast wallet address $(signer "$1"); }
DEPLOYER="$(addr deployer)"; PROVIDER="$(addr provider)"; PAYER="$(addr payer)"; SCORER="$(addr scorer)"
OWNER="$(addr owner)"; SESSION="$(addr session)"; PAUSER="$(addr pauser)"; ARBITER="$(addr arbiter)"
say "throwaway keystores: deployer $DEPLOYER, provider $PROVIDER, payer $PAYER, scorer $SCORER (separate key), policy owner $OWNER, session key $SESSION (no gas), pauser $PAUSER, arbiter $ARBITER (four distinct role holders)"
for a in "$DEPLOYER" "$PROVIDER" "$PAYER" "$SCORER" "$OWNER" "$ARBITER"; do cast rpc anvil_setBalance "$a" 0x8AC7230489E80000 --rpc-url "$RPC" >/dev/null; done # 10 native

# ---- token
if [[ "$MODE" == "local" ]]; then
  (cd "$C" && forge create test/mocks/MockFiatToken.sol:MockFiatToken --rpc-url "$RPC" $(signer deployer) --broadcast --json >"$TMP/token.json" 2>/dev/null)
  TOKEN="$(jq -r .deployedTo "$TMP/token.json")"
  cast send "$TOKEN" "mint(address,uint256)" "$PAYER" 1000000 --rpc-url "$RPC" $(signer deployer) >/dev/null
  cast send "$TOKEN" "mint(address,uint256)" "$OWNER" 300000 --rpc-url "$RPC" $(signer deployer) >/dev/null
  say "local MockFiatToken $TOKEN (test mock, local only); payer minted 1 tUSD8, policy owner 0.3"
else
  TOKEN="$(shared null 'paymentToken(c).address' | tail -1)"
  MM="$(cast call "$TOKEN" 'masterMinter()(address)' --rpc-url "$RPC")"
  cast rpc anvil_impersonateAccount "$MM" --rpc-url "$RPC" >/dev/null
  cast rpc anvil_setBalance "$MM" 0x8AC7230489E80000 --rpc-url "$RPC" >/dev/null
  cast send "$TOKEN" "configureMinter(address,uint256)" "$MM" 1000000 --from "$MM" --unlocked --rpc-url "$RPC" >/dev/null
  cast send "$TOKEN" "mint(address,uint256)" "$PAYER" 200000 --from "$MM" --unlocked --rpc-url "$RPC" >/dev/null
  cast send "$TOKEN" "mint(address,uint256)" "$OWNER" 300000 --from "$MM" --unlocked --rpc-url "$RPC" >/dev/null
  cast rpc anvil_stopImpersonatingAccount "$MM" --rpc-url "$RPC" >/dev/null
  say "fork tUSD8 $TOKEN (packages/shared): decimals $(cast call "$TOKEN" 'decimals()(uint8)' --rpc-url "$RPC"); payer got 0.2 tUSD8, policy owner 0.3, by impersonating masterMinter $MM (fork only)"
fi

# ---- deploy
export FOUNDRY_BROADCAST="$TMP/broadcast"
DEPLOYMENT="$TMP/deployment.json"
cd "$C"
say "== DeployErc8004"
CHAINPE_CREATE2_DEPLOYER="$CREATE2" CHAINPE_ERC8004_SALT_VERSION="$SALT" ${EXISTING_ID:+env CHAINPE_EXISTING_IDENTITY_REGISTRY="$EXISTING_ID"} forge script script/DeployErc8004.s.sol --rpc-url "$RPC" $(signer deployer) --broadcast --slow 2>&1 \
  | grep -E "proxy|bootstrap|owner|salt|ESTIMATED|Estimated total gas|COMPLETE|Error|rror" | tee -a "$LOG"
node script/write-deployment.mjs --network "$NETWORK" --stage erc8004 --chain-id "$CHAIN_ID" --broadcast-dir "$FOUNDRY_BROADCAST" --out "$DEPLOYMENT" | tee -a "$LOG"
ID="$(node -p "require('$DEPLOYMENT').contracts.identityRegistry.proxy")"
VAL="$(node -p "require('$DEPLOYMENT').contracts.validationRegistry.proxy")"
SPEC_HASH="$(cd "$ROOT" && npx tsx -e "import {specHash,MODEL_V1} from './packages/trust-engine/src/index.ts'; console.log(specHash(MODEL_V1))" | tail -1)"
SPEC_HASH_V2="$(cd "$ROOT" && npx tsx -e "import {specHash,MODEL_V2} from './packages/trust-engine/src/index.ts'; console.log(specHash(MODEL_V2))" | tail -1)"
say "== DeployChainPe (+ TrustScoreRegistry, model v1 specHash $SPEC_HASH from packages/trust-engine/models/v1.json)"
CHAINPE_TOKEN_ADDRESS="$TOKEN" CHAINPE_IDENTITY_REGISTRY_ADDRESS="$ID" CHAINPE_VALIDATION_REGISTRY_ADDRESS="$VAL" \
  SCORER_ADDRESS="$SCORER" TRUST_MODEL_SPEC_HASH="$SPEC_HASH" TRUST_MODEL_V2_SPEC_HASH="$SPEC_HASH_V2" PAUSER_ADDRESS="$PAUSER" ARBITER_ADDRESS="$ARBITER" \
  forge script script/DeployChainPe.s.sol --rpc-url "$RPC" $(signer deployer) --broadcast --slow 2>&1 \
  | grep -E "Registry:|Payment:|Escrow:|Policy:|admin|pauser|arbiter|scorer|Estimated total gas|COMPLETE|Error|rror" | tee -a "$LOG"
node script/write-deployment.mjs --network "$NETWORK" --stage full --chain-id "$CHAIN_ID" --broadcast-dir "$FOUNDRY_BROADCAST" --out "$DEPLOYMENT" | tee -a "$LOG"
jq -r '.transactions[] | .hash' "$FOUNDRY_BROADCAST"/DeployErc8004.s.sol/"$CHAIN_ID"/run-latest.json "$FOUNDRY_BROADCAST"/DeployChainPe.s.sol/"$CHAIN_ID"/run-latest.json \
  | while read -r h; do cast receipt "$h" gasUsed --rpc-url "$RPC"; done | awk '{s+=$1} END {print "deployment gasUsed total: " s}' | tee -a "$LOG"
cd "$ROOT"
say "== postcheck"
npx tsx contracts/script/postcheck.ts --deployment "$DEPLOYMENT" --rpc "$RPC" --fresh 2>&1 | tee -a "$LOG" | grep -E "FAIL|PaymentPolicy|postcheck:"
say "== m2-escrow-e2e"
npx tsx contracts/script/m2-escrow-e2e.ts --deployment "$DEPLOYMENT" --rpc "$RPC" \
  --provider "$(signer provider)" --payer "$(signer payer)" --send 2>&1 | tee -a "$LOG"
say "== first-payment (ported to the M2 deployment: ERC-8004 register + ServiceRegistry + settleWithAuthorization)"
npx tsx contracts/script/first-payment.ts --deployment "$DEPLOYMENT" --rpc "$RPC" \
  --provider "$(signer provider)" --payer "$(signer payer)" --send 2>&1 | tee -a "$LOG"
say "== gas: publishService / updateService with maximum-length strings (zk counters NOT exercised on anvil)"
SR="$(node -p "require('$DEPLOYMENT').contracts.serviceRegistry.address")"
AGENT_ID="$(sed -nE 's/^  -> agentId ([0-9]+)$/\1/p' "$LOG" | head -1)" # the provider's agent from the escrow E2E
[[ -n "$AGENT_ID" ]] || { say "FAIL: no agentId in the escrow E2E output"; exit 1; }
MAXNAME="$(printf 'a%.0s' $(seq 1 64))"                                  # 64 bytes, [a-z0-9-]
MAXEP="https://$(printf 'e%.0s' $(seq 1 240)).example"                   # 8 + 240 + 8 = 256 bytes
MAXURI="ipfs://$(printf 'm%.0s' $(seq 1 249))"                           # 256 bytes
MHASH="$(cast keccak max-metadata)"; CAT="$(cast keccak research)"
SIG='publishService(uint256,(string,uint256,bytes32,uint8,address,uint8,uint32,uint32,string,string,bytes32))'
TUP="($MAXNAME,50000,$CAT,3,0x0000000000000000000000000000000000000000,0,600,120,$MAXEP,$MAXURI,$MHASH)"
PUB_GAS="$(cast send "$SR" "$SIG" "$AGENT_ID" "$TUP" --rpc-url "$RPC" $(signer provider) --json | jq -r .gasUsed)"
SID="$(cast call "$SR" 'computeServiceId(uint256,string)(bytes32)' "$AGENT_ID" "$MAXNAME" --rpc-url "$RPC")"
USIG='updateService(bytes32,(string,uint256,bytes32,uint8,address,uint8,uint32,uint32,string,string,bytes32))'
UPD_GAS="$(cast send "$SR" "$USIG" "$SID" "$TUP" --rpc-url "$RPC" $(signer provider) --json | jq -r .gasUsed)"
say "publishService(max strings: name 64 B, endpoint 256 B, metadataURI 256 B) gasUsed $((PUB_GAS)); updateService(same) gasUsed $((UPD_GAS))"
say "== TrustScoreRegistry (scorer key $SCORER; zk counters NOT exercised on anvil)"
TSR="$(node -p "require('$DEPLOYMENT').contracts.trustScoreRegistry.address")"
say "modelSpecHash(1) $(cast call "$TSR" 'modelSpecHash(uint16)(bytes32)' 1 --rpc-url "$RPC") (want $SPEC_HASH)"
NOW="$(cast block latest --field timestamp --rpc-url "$RPC")"
ROOT32="$(cast keccak evidence)"
TUPLE="(uint8,uint8,uint32,uint16,uint64,uint64,bytes32)"
ONE_GAS="$(cast send "$TSR" "commitScore(uint256,$TUPLE)" 1000 "(43,0,1088,1,$NOW,0,$ROOT32)" --rpc-url "$RPC" $(signer scorer) --json | jq -r .gasUsed)"
batch() { # $1 = computedAt; agents 2001..2050
  local ids="" cs=""
  for i in $(seq 1 50); do ids+="$((2000 + i)),"; cs+="(77,62,0,1,$1,0,$ROOT32),"; done
  echo "[${ids%,}]" "[${cs%,}]"
}
read -r IDS CS < <(batch "$NOW")
FRESH_GAS="$(cast send "$TSR" "commitScores(uint256[],$TUPLE[])" "$IDS" "$CS" --rpc-url "$RPC" $(signer scorer) --json | jq -r .gasUsed)"
cast rpc evm_mine --rpc-url "$RPC" >/dev/null
read -r IDS CS < <(batch "$((NOW + 1))")
UPD_GAS="$(cast send "$TSR" "commitScores(uint256[],$TUPLE[])" "$IDS" "$CS" --rpc-url "$RPC" $(signer scorer) --json | jq -r .gasUsed)"
say "commitScore(1 new agent) gasUsed $((ONE_GAS)); commitScores(50 new agents) gasUsed $((FRESH_GAS)) ($((FRESH_GAS / 50))/agent); commitScores(50 updates) gasUsed $((UPD_GAS)) ($((UPD_GAS / 50))/agent)"
if cast send "$TSR" "commitScore(uint256,$TUPLE)" 1000 "(99,99,0,1,$NOW,0,$ROOT32)" --rpc-url "$RPC" $(signer scorer) >/dev/null 2>&1; then
  say "FAIL: a StaleCommitment replay was accepted"; exit 1
fi
say "replay of agent 1000 at the same computedAt: rejected (StaleCommitment) as expected"
read -r IDS CS < <(batch "$((NOW + 2))")
IDS="${IDS%]},9999]"; CS="${CS%]},(1,1,0,1,$((NOW + 2)),0,$ROOT32)]" # 51 entries
if cast send "$TSR" "commitScores(uint256[],$TUPLE[])" "$IDS" "$CS" --rpc-url "$RPC" $(signer scorer) >/dev/null 2>&1; then
  say "FAIL: a 51-entry batch was accepted"; exit 1
fi
say "commitScores(51 entries): rejected (BatchTooLarge) as expected"
if cast send "$TSR" "commitScore(uint256,$TUPLE)" 1001 "(50,50,0,1,$NOW,0,$ROOT32)" --rpc-url "$RPC" $(signer deployer) >/dev/null 2>&1; then
  say "FAIL: the deployer (no SCORER_ROLE) could commit"; exit 1
fi
say "commitScore from the deployer/admin key: rejected (AccessControl) as expected"
say "== rating, validation and score for agent $AGENT_ID (identity registry $ID)"
must() { # label, then cast send arguments: `cast send` exits 0 for a reverted tx, so the receipt status decides
  local l=$1 rc; shift
  rc="$(cast send "$@" --rpc-url "$RPC" --json)"
  say "$l: status $(jq -r .status <<<"$rc"), block $(($(jq -r .blockNumber <<<"$rc"))), gasUsed $(($(jq -r .gasUsed <<<"$rc"))), $(jq '.logs | length' <<<"$rc") log(s)"
  [[ "$(jq -r .status <<<"$rc")" == "0x1" ]] || {
    say "FAIL: $l (gas limit $(cast tx "$(jq -r .transactionHash <<<"$rc")" gas --rpc-url "$RPC"))"
    cast run "$(jq -r .transactionHash <<<"$rc")" --rpc-url "$RPC" 2>&1 | tail -25 | tee -a "$LOG"
    exit 1
  }
}
REP="$(node -p "require('$DEPLOYMENT').contracts.reputationRegistry.proxy")"
FB='giveFeedback(uint256,int128,uint8,string,string,string,string,bytes32)'
ZERO32="0x$(printf '0%.0s' $(seq 1 64))"
must "giveFeedback by the payer" "$REP" "$FB" "$AGENT_ID" 90 0 chainpe rehearsal "" "" "$ZERO32" $(signer payer)
say "rating by the payer: $(cast call "$REP" 'getSummary(uint256,address[],string,string)(uint64,int128,uint8)' "$AGENT_ID" "[$PAYER]" "" "" --rpc-url "$RPC" | tr '\n' ' ')(count, average, decimals)"
if cast send "$REP" "$FB" "$AGENT_ID" 100 0 chainpe rehearsal "" "" "$ZERO32" --rpc-url "$RPC" $(signer provider) >/dev/null 2>&1; then
  say "FAIL: the agent owner could rate its own agent"; exit 1
fi
say "rating by the agent owner: rejected as expected"
RH="$(cast keccak rehearsal-request)"
must validationRequest "$VAL" 'validationRequest(address,uint256,string,bytes32)' "$ARBITER" "$AGENT_ID" https://example.com/r.json "$RH" $(signer provider)
sleep 3 # validationRequest stores block.timestamp: an estimate in the same block prices rewriting it as a no-op and the tx runs out of gas
must validationResponse "$VAL" 'validationResponse(bytes32,uint8,string,bytes32,string)' "$RH" 95 "" "$ROOT32" test $(signer arbiter)
VS="$(cast call "$VAL" 'getValidationStatus(bytes32)(address,uint256,uint8,bytes32,string,uint256)' "$RH" --rpc-url "$RPC")"
say "validation status: $(tr '\n' ' ' <<<"$VS")"
[[ "$(sed -n 2p <<<"$VS")" == "$AGENT_ID" && "$(sed -n 3p <<<"$VS")" == "95" ]] || { say "FAIL: the stored validation is not 95 for agent $AGENT_ID"; exit 1; }
must commitScore "$TSR" "commitScore(uint256,$TUPLE)" "$AGENT_ID" "(77,62,0,1,$NOW,0,$ROOT32)" $(signer scorer)
say "score committed for agent $AGENT_ID: $(cast call "$TSR" "getScore(uint256)($TUPLE)" "$AGENT_ID" --rpc-url "$RPC")"
say "== PaymentPolicy end to end (m5-policy-e2e.ts; owner + session throwaway keystores, the session key holds no gas)"
say "session key native balance: $(cast balance "$SESSION" --rpc-url "$RPC") wei"
npx tsx contracts/script/m5-policy-e2e.ts --deployment "$DEPLOYMENT" --rpc "$RPC" \
  --provider "$(signer provider)" --owner "$(signer owner)" --session "$(signer session)" --send 2>&1 | tee -a "$LOG"
[[ "${PIPESTATUS[0]}" == "0" ]] || { say "FAIL: m5-policy-e2e"; exit 1; }
say "session key native balance after the run: $(cast balance "$SESSION" --rpc-url "$RPC") wei (it never sent a tx)"
say "== rehearsal ($MODE) done. Temp dir (deleted on exit): $TMP"
