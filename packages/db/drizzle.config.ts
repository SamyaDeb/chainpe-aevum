import { defineConfig } from 'drizzle-kit';

// Migrations are generated (`npm run generate -w @chainpe-aevum/db`), committed and reviewed. Never `drizzle-kit push`.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './drizzle',
  strict: true,
  verbose: false,
});
