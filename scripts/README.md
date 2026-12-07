# scripts

Repository tools. Run them with `npx tsx scripts/<name>.ts` or the npm scripts in the root `package.json`. Tests: `scripts/test/` (run by `npm test`).

| Script | What it does |
|---|---|
| `check-opcodes.ts` | checks that the bytecode runs on Aevum: shanghai config, no Cancun opcodes (`npm run check:opcodes`) |
| `install-forge-deps.sh` | clones forge-std and OpenZeppelin at pinned commits into `contracts/lib/` (`npm run contracts:deps`) |
| `check-erc8004-vendor.ts` | checks the vendored ERC-8004 files against `erc8004-upstream.json` and upstream (`npm run check:erc8004`) |
| `provenance-check.ts` | checks that every dependency is pinned and listed in `provenance-pins.json` (`npm run check:provenance`) |
| `typecheck.ts` | type-checks the root and every workspace (`npm run typecheck`) |
| `verify-score.ts` | recomputes an on-chain trust score from an indexer database |
| `verify-token.ts` | checks how tUSD8 behaves on-chain (`npm run verify:token`) |
| `e2e/` | end-to-end tests on a local stack (`npm run e2e`) |
| `smoke-aevum.sh` | smoke test against the hosted stack |
| `start-market.sh` | runs the market services and their payment proxies |
| `pack-npm.ts` | builds the npm packages into `dist-npm/`; publishes nothing (`npm run pack:npm`) |
