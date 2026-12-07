import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { buildCsp, securityHeaders, type CspEnv } from './csp.ts';

/** Injects the CSP meta tag into the built index.html only: the dev server needs inline HMR scripts. */
function cspPlugin(env: CspEnv): Plugin {
  return {
    name: 'chainpe-csp',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: () => [
        {
          tag: 'meta',
          attrs: { 'http-equiv': 'Content-Security-Policy', content: buildCsp(env) },
          injectTo: 'head-prepend',
        },
      ],
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), 'VITE_'), ...pickVite(process.env) } as CspEnv;
  return {
    plugins: [react(), cspPlugin(env)],
    server: {
      port: 5173,
      strictPort: true,
      // the API (apps/api, PORT 8080) behind the same origin, so the SIWE cookie is first-party in dev
      proxy: {
        '/v1': { target: process.env.CHAINPE_API_PROXY ?? 'http://127.0.0.1:8080', changeOrigin: false, ws: true },
      },
    },
    preview: { port: 4173, headers: securityHeaders(env) },
    // assetsInlineLimit 0: small font subsets would otherwise become data: URIs, which font-src 'self' blocks
    build: { target: 'es2022', sourcemap: true, chunkSizeWarningLimit: 1500, assetsInlineLimit: 0 },
  };
});

function pickVite(e: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(e).filter((kv): kv is [string, string] => kv[0].startsWith('VITE_') && typeof kv[1] === 'string'),
  );
}
