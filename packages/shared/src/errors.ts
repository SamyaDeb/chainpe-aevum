/**
 * Typed errors: `ChainPeError { code, message, details, cause }`.
 * Codes are API codes plus the shared-package codes below and contract error names.
 */
export type SharedErrorCode =
  | 'VALIDATION_ERROR' // malformed input (API code)
  | 'AMOUNT_PRECISION' // more decimals than the token has
  | 'NETWORK_NOT_CONFIGURED' // unknown network id, or a required contract / token address is missing
  | 'DEPLOYMENT_INVALID' // contracts/deployments/<id>.json is unreadable or inconsistent
  | 'CHAIN_MISMATCH'; // assertChain(): the RPC does not serve the configured chain

export class ChainPeError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ChainPeError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** a required contract (or the payment token) is not configured. */
export class NetworkNotConfigured extends ChainPeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('NETWORK_NOT_CONFIGURED', message, details);
    this.name = 'NetworkNotConfigured';
  }
}
