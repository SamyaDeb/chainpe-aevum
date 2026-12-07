import { useNet } from '../app/NetworkContext.tsx';
import { env } from '../env.ts';
import { useRequireChain } from '../hooks/useRequireChain.ts';
import { useSession } from '../hooks/useSession.tsx';
import { useAccount } from 'wagmi';

export function Banners() {
  const net = useNet();
  const gate = useRequireChain();
  const { isConnected } = useAccount();
  const s = useSession();
  return (
    <div className="flex flex-col">
      {env.mock && (
        <div className="border-b border-accent/40 bg-accent/10 px-4 py-1.5 text-xs" role="status">
          Mock mode (VITE_MOCK=1): fixture data and an in-memory wallet. Nothing is sent to the API or to any chain.
        </div>
      )}
      {!net.erc8004Canonical && (
        <div className="border-b border-border bg-surface px-4 py-1.5 text-xs text-muted" data-testid="erc8004-banner">
          {net.identityShared
            ? 'Agent identities come from the ERC-8004 registry already on Aevum (deployed by the tUSD8 deployer).'
            : 'Identity registries deployed by ChainPe for the testnet (ERC-8004 reference code, not the canonical registries).'}
        </div>
      )}
      {(gate.reason === 'wrong-chain' || gate.reason === 'network-blocked') && isConnected && (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-warn/40 bg-warn/10 px-4 py-2 text-sm"
          role="alert"
          data-testid="chain-gate"
        >
          <span>{gate.message} Wallet writes are disabled.</span>
          {gate.reason === 'wrong-chain' && (
            <>
              <button type="button" className="btn" onClick={() => void gate.switchChain()} disabled={gate.busy}>
                Switch network
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => void gate.addChain()} disabled={gate.busy}>
                Add network to wallet
              </button>
            </>
          )}
          {gate.error && <span className="text-danger">{gate.error}</span>}
        </div>
      )}
      {s.mismatch && (
        <div className="border-b border-warn/40 bg-warn/10 px-4 py-2 text-sm" role="alert">
          The connected wallet is not the signed-in account ({s.address}). Owner actions are disabled; sign in again
          with this wallet.
        </div>
      )}
    </div>
  );
}
