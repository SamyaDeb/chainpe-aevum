import react from '@vitejs/plugin-react';
import { defineProject } from 'vitest/config';

// Component tests. Playwright flows live in e2e/ and run with `npm run test:e2e`.
export default defineProject({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['./test/setup.ts'],
  },
});
