/**
 * E2E-01 step 13: the LIVE dashboard build (no mock code; VITE_ALLOW_LOCAL_CHAIN=1 so chain 31337 passes the chain gate) served by
 * `vite preview`, with /v1 (HTTP + WS) proxied to this scenario's API. `scripts/e2e/run.ts` builds it once into apps/dashboard/dist-e2e;
 * a scenario run on its own builds it on first use.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { preview, type PreviewServer } from 'vite';
import { REPO_ROOT, freePort } from '@chainpe-aevum/devkit';

const ROOT = resolve(REPO_ROOT, 'apps/dashboard');
export const DIST = 'dist-e2e';

export async function buildDashboard(force = false): Promise<void> {
  if (!force && existsSync(join(ROOT, DIST, 'index.html'))) return;
  // in the app's own folder (PostCSS / Tailwind resolve their configs from the cwd), as `npm run build` does
  await promisify(execFile)('npx', ['vite', 'build', '--outDir', DIST, '--logLevel', 'warn'], {
    cwd: ROOT,
    env: { ...process.env, VITE_ALLOW_LOCAL_CHAIN: '1' },
    maxBuffer: 32 * 1024 * 1024,
  });
}

export async function serveDashboard(apiUrl: string): Promise<{ url: string; close(): Promise<void> }> {
  await buildDashboard();
  const port = await freePort();
  process.env.CHAINPE_API_PROXY = new URL(apiUrl).origin; // vite.config.ts preview.proxy (/v1, ws: true)
  const server: PreviewServer = await preview({
    root: ROOT,
    configFile: resolve(ROOT, 'vite.config.ts'),
    // 'silent': the WS proxy logs ECONNRESET for every socket the browser closes on page change
    logLevel: 'silent',
    build: { outDir: DIST },
    preview: { host: '127.0.0.1', port, strictPort: true },
  });
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.httpServer.close(() => r())),
  };
}
