/**
 * the E2E suite. Run through `npm run e2e` (scripts/e2e/run.ts), which prepares the shared
 * prerequisites once (compose Postgres, forge artifacts, the cached dev-chain state, the live dashboard build).
 * Each scenario file starts its own anvil + database + services (lib/stack.ts), so files run in parallel without sharing state.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['scripts/e2e/scenarios/**/*.e2e.ts'],
    pool: 'forks',
    fileParallelism: true,
    maxWorkers: parseInt(process.env.E2E_WORKERS ?? '4', 10),
    testTimeout: 240_000,
    hookTimeout: 300_000,
    sequence: { concurrent: false },
    retry: 0,
    reporters: process.env.E2E_JSON ? ['default', ['json', { outputFile: process.env.E2E_JSON }]] : ['default'],
  },
});
