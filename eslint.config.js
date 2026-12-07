// ESLint flat config for the whole monorepo.
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const MONEY_MESSAGE =
  'Money is bigint atomic units (tUSD8 = 6 decimals). Use the bigint helpers in @chainpe-aevum/shared (toAtomic/fromAtomic), never floats.';

/**
 * Paths that handle amounts. Floats and Number() coercion are banned here.
 * Whole packages that move money, plus any file anywhere whose name says it handles money.
 */
export const MONEY_PATHS = [
  'packages/shared/src/**',
  'packages/sdk/src/**',
  'packages/cli/src/**',
  'apps/api/src/**',
  'services/indexer/src/**',
  'services/relayer/src/**',
  // new code that handles amounts
  'packages/db/src/**',
  'packages/devkit/src/**',
  'packages/agent-discovery/src/**',
  'services/trust-scoring/src/**',
  // the trust engine converts amounts in exactly one helper (src/amount.ts, one inline disable)
  'packages/trust-engine/src/**',
  // the whole dashboard renders and builds amounts
  'apps/dashboard/src/**',
  // the E2E suite and the examples build and assert amounts
  'scripts/e2e/**',
  'examples/**',
  '**/*{money,Money,amount,Amount,payment,Payment,escrow,Escrow,policy,Policy,price,Price,balance,Balance}*.{ts,tsx,js,mjs}',
];

export const moneyRules = {
  'no-restricted-globals': ['error', { name: 'parseFloat', message: MONEY_MESSAGE }],
  'no-restricted-syntax': [
    'error',
    { selector: "CallExpression[callee.type='Identifier'][callee.name='Number']", message: MONEY_MESSAGE },
    { selector: "NewExpression[callee.type='Identifier'][callee.name='Number']", message: MONEY_MESSAGE },
    {
      selector: "MemberExpression[object.name='Number'][property.name=/^(parseFloat|parseInt)$/]",
      message: MONEY_MESSAGE,
    },
    { selector: "UnaryExpression[operator='+']", message: `Unary + coerces to a float. ${MONEY_MESSAGE}` },
  ],
};

export default defineConfig([
  globalIgnores([
    '**/node_modules/',
    '**/dist/',
    'dist-npm/',
    '**/build/',
    '**/coverage/',
    'contracts/lib/',
    'contracts/out/',
    'contracts/cache/',
    'contracts/broadcast/',
    'apps/dashboard/dist-mock/',
    'apps/dashboard/dist-stack/',
    'apps/dashboard/dist-e2e/',
    'apps/dashboard/playwright-report-stack/',
    'apps/dashboard/test-results/',
    'apps/dashboard/playwright-report/',
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node } },
    rules: {
      eqeqeq: ['error', 'always'],
      'no-console': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // the dashboard runs in the browser
    files: ['apps/dashboard/src/**/*.{ts,tsx}', 'apps/dashboard/e2e/**/*.ts', 'apps/dashboard/test/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  { files: MONEY_PATHS, rules: moneyRules },
  prettier,
]);
