/** RainbowKit connect button + SIWE chip ("signed in as 0x…") + logout. */
import { ConnectButton } from '@rainbow-me/rainbowkit';
import { useSession } from '../hooks/useSession.tsx';
import { shortHash } from '../lib/format.ts';
import { decodeError } from '../lib/txErrors.ts';

export function WalletButton() {
  const s = useSession();
  return (
    <ConnectButton.Custom>
      {({ account, chain, openConnectModal, openAccountModal, openChainModal, mounted }) => {
        if (!mounted) return <span className="h-9 w-24" aria-hidden="true" />;
        if (!account)
          return (
            <button type="button" className="btn btn-primary" onClick={openConnectModal}>
              Connect wallet
            </button>
          );
        return (
          <div className="flex min-w-0 items-center gap-2">
            {chain?.unsupported && (
              <button type="button" className="btn border-warn text-warn" onClick={openChainModal}>
                Wrong network
              </button>
            )}
            {s.status === 'signed-in' ? (
              <span
                className="hidden items-center gap-1 rounded-full border border-ok/40 px-2 py-1 text-xs text-ok md:inline-flex"
                data-testid="signed-in-chip"
              >
                signed in as <span className="mono">{shortHash(s.address ?? '')}</span>
                <button
                  type="button"
                  className="ml-1 text-muted underline hover:text-text"
                  onClick={() => void s.signOut()}
                >
                  log out
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="btn"
                onClick={() => void s.signIn().catch(() => undefined)}
                disabled={s.signingIn || s.status === 'loading'}
                title={s.signInError ? decodeError(s.signInError).message : 'Sign-In with Ethereum (EIP-4361)'}
              >
                {s.signingIn ? 'Check your wallet…' : 'Sign in'}
              </button>
            )}
            <button
              type="button"
              className="btn mono"
              onClick={openAccountModal}
              aria-label={`Wallet ${account.address}`}
            >
              {account.displayName}
            </button>
          </div>
        );
      }}
    </ConnectButton.Custom>
  );
}
