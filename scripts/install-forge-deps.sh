#!/usr/bin/env bash
# Install pinned Solidity dependencies into contracts/lib/ (git-ignored).
# Each dependency is pinned by tag AND commit; the script fails if the tag resolves to another commit.
# Keep in sync with scripts/provenance-pins.json.
# OpenZeppelin stays at v5.3.0: from v5.4.0 SignatureChecker, and from v5.5.0 also EIP712 (via Strings -> Bytes),
# contain `mcopy`, which does not compile for shanghai (Aevum).
# openzeppelin-contracts-upgradeable is the release that matches v5.3.0 (needed by the vendored ERC-8004 registries).
# Its own `@openzeppelin/contracts` imports resolve to the v5.3.0 above via contracts/remappings.txt (its git submodule is not cloned).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIB="$ROOT/contracts/lib"
mkdir -p "$LIB"

# name | upstream | tag | commit
DEPS=(
  "forge-std|https://github.com/foundry-rs/forge-std|v1.17.0|f3dae6e6ee381f25eb6a246f7da9b85c91a68219"
  "openzeppelin-contracts|https://github.com/OpenZeppelin/openzeppelin-contracts|v5.3.0|e4f70216d759d8e6a64144a9e1f7bbeed78e7079"
  "openzeppelin-contracts-upgradeable|https://github.com/OpenZeppelin/openzeppelin-contracts-upgradeable|v5.3.0|60b305a8f3ff0c7688f02ac470417b6bbf1c4d27"
)

for dep in "${DEPS[@]}"; do
  IFS='|' read -r name url tag commit <<<"$dep"
  dir="$LIB/$name"
  if [[ -d "$dir/.git" ]] && [[ "$(git -C "$dir" rev-parse HEAD)" == "$commit" ]]; then
    echo "ok       $name $tag ($commit)"
    continue
  fi
  rm -rf "$dir"
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "$url" "$dir"
  got="$(git -C "$dir" rev-parse HEAD)"
  if [[ "$got" != "$commit" ]]; then
    echo "FAIL     $name: tag $tag is $got, expected $commit (upstream tag moved?)" >&2
    rm -rf "$dir"
    exit 1
  fi
  echo "install  $name $tag ($commit)"
done
