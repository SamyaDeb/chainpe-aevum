/**
 * render apps/api/src/openapi/spec.ts to apps/api/openapi.yaml and the typed clients (SDK + dashboard).
 *   tsx scripts/gen-api.ts          write the files
 *   tsx scripts/gen-api.ts --check  fail when a committed file differs from a fresh render (CI: npm run api:check)
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderAll } from '../apps/api/src/openapi/generate.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const check = process.argv.includes('--check');
const files = await renderAll(root);
let stale = 0;
for (const [rel, text] of Object.entries(files)) {
  const abs = join(root, rel);
  const cur = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
  if (cur === text) continue;
  if (check) {
    console.error(`api-check FAIL: ${rel} is stale; run npm run api:generate`);
    stale++;
  } else {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
    console.log(`wrote ${rel}`);
  }
}
if (stale > 0) process.exit(1);
console.log(check ? `api-check OK: ${Object.keys(files).length} files up to date` : 'api:generate done');
