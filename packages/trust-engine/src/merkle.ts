/**
 * Evidence Merkle root.
 *   leaf = keccak256(abi.encode(uint8 kind, bytes32 id, uint256 agentId, uint32 weight1e6, int64 contribution1e6))
 * Leaves are sorted by (kind, id). Inner nodes hash the sorted pair (commutative), as OpenZeppelin MerkleProof expects;
 * an odd node at the end of a level is promoted unchanged. No leaves → root 0x00…00; one leaf → root = leaf.
 */
import { concat, encodeAbiParameters, keccak256, type Hex } from 'viem';
import { EVIDENCE_KIND, type EvidenceItem } from './types.ts';

export const ZERO32 = `0x${'0'.repeat(64)}` as Hex;

export function evidenceLeaf(agentId: string, it: EvidenceItem): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'uint8' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'int64' }],
      [EVIDENCE_KIND[it.kind], it.id, BigInt(agentId), it.weight1e6, BigInt(it.contribution1e6)],
    ),
  );
}

export const hashPair = (a: Hex, b: Hex): Hex =>
  BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));

export function sortEvidence(items: EvidenceItem[]): EvidenceItem[] {
  return [...items].sort(
    (a, b) =>
      EVIDENCE_KIND[a.kind] - EVIDENCE_KIND[b.kind] ||
      (a.id.toLowerCase() < b.id.toLowerCase() ? -1 : a.id.toLowerCase() > b.id.toLowerCase() ? 1 : 0),
  );
}

/** layers[0] = leaves … layers[last] = [root] */
export function merkleLayers(leaves: Hex[]): Hex[][] {
  if (leaves.length === 0) return [[ZERO32]];
  const layers: Hex[][] = [leaves];
  while (layers[layers.length - 1]!.length > 1) {
    const cur = layers[layers.length - 1]!;
    const next: Hex[] = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? hashPair(cur[i]!, cur[i + 1]!) : cur[i]!);
    layers.push(next);
  }
  return layers;
}

export function merkleProof(layers: Hex[][], index: number): Hex[] {
  const proof: Hex[] = [];
  for (let l = 0; l < layers.length - 1; l++) {
    const layer = layers[l]!;
    const sib = index ^ 1;
    if (sib < layer.length) proof.push(layer[sib]!);
    index >>= 1;
  }
  return proof;
}

/** OpenZeppelin MerkleProof.processProof equivalent */
export function processProof(leaf: Hex, proof: Hex[]): Hex {
  return proof.reduce((h, p) => hashPair(h, p), leaf);
}

export interface EvidenceTree {
  root: Hex;
  leaves: Array<EvidenceItem & { leaf: Hex; proof: Hex[] }>;
}

export function evidenceTree(agentId: string, items: EvidenceItem[]): EvidenceTree {
  const sorted = sortEvidence(items);
  const leaves = sorted.map((it) => evidenceLeaf(agentId, it));
  const layers = merkleLayers(leaves);
  return {
    root: layers[layers.length - 1]![0]!,
    leaves: sorted.map((it, i) => ({ ...it, leaf: leaves[i]!, proof: merkleProof(layers, i) })),
  };
}

export const evidenceRoot = (agentId: string, items: EvidenceItem[]): Hex => evidenceTree(agentId, items).root;
