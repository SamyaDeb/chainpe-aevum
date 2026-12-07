/**
 * gate: `drizzle-kit check` (migration consistency) plus a drift check: `drizzle-kit generate` must find nothing to
 * migrate, i.e. packages/db/src/schema.ts and the committed migrations agree. A drift migration is deleted and the check fails.
 *
 * Usage: tsx scripts/db-check.ts
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../packages/db', import.meta.url));
const kit = fileURLToPath(new URL('../node_modules/drizzle-kit/bin.cjs', import.meta.url));
const run = (args: string[]) => execFileSync(process.execPath, [kit, ...args], { cwd: dir, encoding: 'utf8' });

run(['check']);
const before = new Set(readdirSync(join(dir, 'drizzle')));
const metaBackup = mkdtempSync(join(tmpdir(), 'db-check-'));
cpSync(join(dir, 'drizzle/meta'), metaBackup, { recursive: true });
const out = run(['generate', '--name=drift_check']);
const added = readdirSync(join(dir, 'drizzle')).filter((f) => !before.has(f));
if (added.length > 0) {
  for (const f of added) rmSync(join(dir, 'drizzle', f), { recursive: true });
  rmSync(join(dir, 'drizzle/meta'), { recursive: true });
  cpSync(metaBackup, join(dir, 'drizzle/meta'), { recursive: true }); // restore journal + snapshots
  console.error(
    `db-check FAIL: schema.ts differs from the committed migrations (drizzle-kit wanted ${added.join(', ')}).`,
  );
  console.error('Run `npm run generate -w @chainpe-aevum/db`, review the SQL and keep it in the same change.');
  process.exit(1);
}
rmSync(metaBackup, { recursive: true });
console.log(`db-check OK: drizzle-kit check clean; ${out.trim().split('\n').pop()}`);
