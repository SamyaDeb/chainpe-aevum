import { defineProject } from 'vitest/config';

// Integration tests use Postgres (docker compose) and anvil: longer timeouts than the unit-test default.
export default defineProject({
  test: { testTimeout: 120_000, hookTimeout: 300_000 },
});
