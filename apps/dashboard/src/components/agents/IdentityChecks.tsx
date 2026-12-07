/** IdentityChecks: the 4 checks, each with a tooltip that explains it. */
import { Tooltip } from '../ui/Tooltip.tsx';

export const CHECKS = [
  {
    key: 'registered',
    label: 'Registered',
    explain:
      'The agent exists in the identity registry (ERC-8004 register): agentId is an NFT owned by the owner address.',
  },
  {
    key: 'walletVerified',
    label: 'Wallet verified',
    explain:
      'An agentWallet is set through setAgentWallet, which needs an EIP-712 AgentWalletSet signature from that wallet. Payments go to it.',
  },
  {
    key: 'cardValid',
    label: 'Card valid',
    explain:
      'The indexer fetched the registration file at agentURI, it matches agent-registration.schema.json, and its registrations[] names this agentId and registry.',
  },
  {
    key: 'domainVerified',
    label: 'Domain verified',
    explain:
      'The service endpoint domain serves the same registration JSON at /.well-known/agent-registration.json (checked by the indexer).',
  },
] as const;

export function IdentityChecks({ checks, compact = false }: { checks: Record<string, unknown>; compact?: boolean }) {
  return (
    <ul className="flex flex-wrap gap-2" aria-label="Identity checks">
      {CHECKS.map((c) => {
        const ok = checks[c.key] === true;
        return (
          <li key={c.key}>
            <Tooltip content={c.explain}>
              <button
                type="button"
                data-check={c.key}
                data-ok={ok}
                className={`inline-flex h-7 items-center gap-1 rounded-full border px-2 text-xs ${ok ? 'border-ok/50 text-ok' : 'border-border-strong text-muted'}`}
                aria-label={`${c.label}: ${ok ? 'yes' : 'no'}. ${c.explain}`}
              >
                <span aria-hidden="true">{ok ? '✓' : '○'}</span>
                {compact ? null : c.label}
                {compact && <span className="sr-only">{c.label}</span>}
              </button>
            </Tooltip>
          </li>
        );
      })}
    </ul>
  );
}
