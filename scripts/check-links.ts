/**
 * every link in README.md must resolve. Relative links → the file (and #anchor heading/id) exists in the repo;
 * https links → GET answers < 400 (explorer, live site). Usage: npx tsx scripts/check-links.ts [files…] [--offline]
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const offline = args.includes('--offline');
const files = args.filter((a) => !a.startsWith('--'));
const targets = files.length ? files : ['README.md', 'docs/KNOWN_LIMITS.md', 'docs/PROVIDERS.md'];
const slug = (h: string) =>
  h
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-');

function anchors(md: string): Set<string> {
  const out = new Set<string>();
  for (const m of md.matchAll(/^#+\s+(.+)$/gm)) out.add(slug(m[1]!));
  for (const m of md.matchAll(/<a id="([^"]+)"/g)) out.add(m[1]!);
  return out;
}

let bad = 0;
const seen = new Map<string, Promise<number>>();
for (const f of targets) {
  const md = readFileSync(join(root, f), 'utf8');
  const links = [...md.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!);
  for (const l of links) {
    if (l.startsWith('mailto:')) continue;
    if (/^https?:\/\//.test(l)) {
      if (offline) continue;
      if (!seen.has(l))
        seen.set(
          l,
          fetch(l, { redirect: 'follow', signal: AbortSignal.timeout(20_000) }).then(
            (r) => r.status,
            () => 0,
          ),
        );
      const st = await seen.get(l)!;
      if (st === 0 || st >= 400) {
        bad++;
        console.log(`FAIL ${f}: ${l} → ${st || 'no answer'}`);
      }
      continue;
    }
    const [path, anchor] = l.split('#');
    const abs = path ? resolve(dirname(join(root, f)), path) : join(root, f);
    if (!existsSync(abs)) {
      bad++;
      console.log(`FAIL ${f}: ${l} → missing file`);
      continue;
    }
    if (anchor && abs.endsWith('.md') && !anchors(readFileSync(abs, 'utf8')).has(anchor)) {
      bad++;
      console.log(`FAIL ${f}: ${l} → missing anchor #${anchor}`);
    }
  }
  console.log(`${f}: ${links.length} links checked`);
}
if (bad) {
  console.log(`check-links: ${bad} broken`);
  process.exit(1);
}
console.log('check-links: OK');
