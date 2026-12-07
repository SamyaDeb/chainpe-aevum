/**
 * Golden vectors for the evidence Merkle tree: written by TS, proven in Solidity by
 * contracts/test/EvidenceMerkle.t.sol with OpenZeppelin MerkleProof.verify. Inputs: the TE-02, TE-07 and TE-13 evidence sets
 * plus edge sizes (1, 2, 3 leaves). `merkle.test.ts` fails when the committed file differs from a fresh generation.
 * Run: npx tsx packages/trust-engine/test/gen-merkle-vectors.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { evidenceTree, type ScoreOutput } from '../src/index.ts';

export const VECTORS_FILE = new URL('./merkle-vectors.json', import.meta.url);
const KIND = { service_request: 1, feedback: 2, validation: 3, payment: 4, dispute: 5, risk_flag: 6 } as const;

export function buildVectors() {
  const fx = (id: string, v: string, agent: string) =>
    (
      JSON.parse(readFileSync(new URL(`./fixtures/${id}.json`, import.meta.url), 'utf8')) as {
        variants: Record<string, { expected: Record<string, ScoreOutput> }>;
      }
    ).variants[v]!.expected[agent]!;
  const sets = [
    fx('TE-02', 'main', '1'),
    fx('TE-07', 'main', '1'),
    fx('TE-13', 'validated', '2'),
    fx('TE-12', 'main', '1'),
  ];
  const base = sets[0]!.evidence;
  const extra = [base.slice(0, 1), base.slice(0, 2), base.slice(0, 3)].map((ev, i) => ({
    ...sets[0]!,
    agentId: String(900 + i),
    evidence: ev,
  }));
  const out = {
    agentIds: [] as string[],
    roots: [] as string[],
    kinds: [] as number[],
    ids: [] as string[],
    weights: [] as number[],
    contributions: [] as string[],
    leafAgent: [] as number[],
    leaves: [] as string[],
    proofOffsets: [] as number[],
    proofLengths: [] as number[],
    proofs: [] as string[],
  };
  for (const [si, s] of [...sets, ...extra].entries()) {
    const t = evidenceTree(s.agentId, s.evidence);
    out.agentIds.push(s.agentId);
    out.roots.push(t.root);
    for (const l of t.leaves) {
      out.kinds.push(KIND[l.kind]);
      out.ids.push(l.id);
      out.weights.push(l.weight1e6);
      out.contributions.push(String(l.contribution1e6));
      out.leafAgent.push(si);
      out.leaves.push(l.leaf);
      out.proofOffsets.push(out.proofs.length);
      out.proofLengths.push(l.proof.length);
      out.proofs.push(...l.proof);
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)) {
  writeFileSync(VECTORS_FILE, `${JSON.stringify(buildVectors(), null, 1)}\n`);
  console.log('wrote merkle-vectors.json');
}
