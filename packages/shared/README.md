# packages/shared

Network config (single source of chain ids, RPCs, token domain, deployment loading: `src/networks/`), `assertChain()` (`src/chain.ts`), bigint money helpers (`src/money.ts`), shared types (`src/types.ts`), typed errors (`src/errors.ts`). Intent hashing + EIP-3009 typed data (`src/intent.ts`, golden vectors in `test/vectors.json` from `contracts/script/Vectors.s.sol`), generated ABIs (`abi/`, `npm run abi:export`). Schemas follow.

**Browser entry:** `@chainpe-aevum/shared/browser` (`src/browser.ts`) exports the same helpers without Node built-ins (no deployment-file reads, Ajv schemas or safe-fetch). Its `getNetwork` never reads a file or `process.env`: pass the deployment (the dashboard passes the API's `/network`) and, if needed, `env`. Network resolution itself lives in `src/networks/config.ts`, shared by both entries.
