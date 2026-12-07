/** Build-time configuration (VITE_*). No network values here: chain, RPC, explorer and addresses come from the API's /network. */
export const env = {
  mock: import.meta.env.VITE_MOCK === '1',
  apiUrl: (import.meta.env.VITE_API_URL ?? '/v1').replace(/\/$/, ''),
  walletConnectProjectId: import.meta.env.VITE_WALLETCONNECT_PROJECT_ID?.trim() || undefined,
  allowLocalChain: import.meta.env.DEV || import.meta.env.VITE_ALLOW_LOCAL_CHAIN === '1',
} as const;
