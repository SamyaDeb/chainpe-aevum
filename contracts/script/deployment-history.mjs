/**
 * a ChainPe redeploy keeps the retired contracts as history instead of losing them. Pure helper of write-deployment.mjs
 * (tested in scripts/test/deployment-history.test.ts). ERC-8004 registries move to `history` only when their address changed (:
 * the switch to the identity registry already on Aevum); verification links of contracts whose address did not change are kept.
 */
export const CHAINPE_KEYS = [
  'serviceRegistry',
  'chainPePayment',
  'agentPaymentEscrow',
  'trustScoreRegistry',
  'paymentPolicy',
];

export const REGISTRY_KEYS = ['identityRegistry', 'reputationRegistry', 'validationRegistry'];

const addrOf = (e) => (e?.proxy ?? e?.address ?? '').toLowerCase();
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

/** `next` (freshly written) merged with the file it replaces (`prev`, or null). History is oldest first: v1, v2, … */
export function mergeWithPrevious(prev, next) {
  if (!prev || prev.stage === 'erc8004' || next.stage === 'erc8004' || prev.network !== next.network || !prev.contracts)
    return next;
  const verified = { ...(next.verified ?? {}) };
  for (const [k, link] of Object.entries(prev.verified ?? {}))
    if (!(k in verified) && next.contracts[k] && addrOf(prev.contracts[k]) === addrOf(next.contracts[k]))
      verified[k] = link;
  const history = [...(prev.history ?? [])];
  const changed = (k) => prev.contracts[k] && addrOf(prev.contracts[k]) !== addrOf(next.contracts[k]);
  if (CHAINPE_KEYS.some(changed)) {
    const keys = [...REGISTRY_KEYS.filter(changed), ...CHAINPE_KEYS];
    history.push({
      label: `v${history.length + 1}`,
      retiredAt: next.generatedAt,
      deployedAtBlock: Math.min(...CHAINPE_KEYS.filter((k) => prev.contracts[k]).map((k) => prev.contracts[k].block)),
      contracts: pick(prev.contracts, keys),
      roles: prev.roles,
      trustModels: prev.trustModels,
      verified: pick(prev.verified ?? {}, keys),
      gitCommit: prev.source?.gitCommit,
    });
  }
  return { ...next, verified, ...(history.length > 0 ? { history } : {}) };
}
