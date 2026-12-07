import { defineConfig } from 'vitest/config';

// One Vitest run for the whole monorepo. Each workspace folder is a project;
// a folder without tests is fine (passWithNoTests) until its task adds them.
// Coverage gates: shared money/intent 100 %, the rest of shared ≥ 90 % lines, trust-engine ≥ 90 % lines.
export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      { extends: true, test: { name: 'scripts', include: ['scripts/**/*.test.ts'] } },
      'apps/*',
      'packages/*',
      'services/*',
      'examples/*',
    ],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: [
        '**/*.d.ts',
        'packages/*/src/index.ts',
        'packages/shared/src/types.ts',
        'packages/shared/src/networks/types.ts',
      ],
      reporter: [['text', { skipFull: false }], 'json-summary'],
      thresholds: {
        'packages/shared/src/**/*.ts': { lines: 90, functions: 90, branches: 85, statements: 90 },
        'packages/shared/src/money.ts': { lines: 100, functions: 100, branches: 100, statements: 100 },
        'packages/shared/src/intent.ts': { lines: 100, functions: 100, branches: 100, statements: 100 },
        // enforced, not just reported
        'packages/trust-engine/src/**/*.ts': { lines: 90, functions: 90, statements: 90 },
      },
    },
  },
});
