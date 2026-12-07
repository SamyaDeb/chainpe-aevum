/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" = fixtures + an in-memory wallet; nothing leaves the browser (Mock mode) */
  readonly VITE_MOCK?: string;
  /** API base incl. /v1. Default "/v1" (same origin; the dev server proxies it to apps/api) */
  readonly VITE_API_URL?: string;
  /** WalletConnect is offered only when this is set */
  readonly VITE_WALLETCONNECT_PROJECT_ID?: string;
  /** "1" lets a production build write to the local anvil chain (always allowed by the dev server) */
  readonly VITE_ALLOW_LOCAL_CHAIN?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
