/** logic: documents and hash checks, the wallet-set signature, service publish encoding, risk helpers, /network verification. */
import { decodeFunctionData, keccak256, toBytes, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { identityRegistryAbi, reputationRegistryAbi, serviceRegistryAbi } from '@chainpe-aevum/shared/browser';
import { CONTRACTS, network } from '../src/api/mock/fixtures.ts';
import { mockAddress } from '../src/api/mock/ids.ts';
import { setAgentUriTx } from '../src/components/agents/AgentUriDialog.tsx';
import { agentWalletSetTypedData, checkWalletSignature } from '../src/components/agents/WalletSetFlow.tsx';
import { appendResponseTx } from '../src/components/reputation/ReputationView.tsx';
import { convexHull } from '../src/components/risk/CounterpartyGraph.tsx';
import { cycles, flaggedPairs, toRiskFlags } from '../src/components/risk/RiskView.tsx';
import { buildMetadata, serviceInput, type ServiceDraft } from '../src/components/services/ServiceForm.tsx';
import {
  decodeAgentUri,
  docHash,
  metadataHashCheck,
  rejectionSentence,
  storeHashOf,
  ZERO32,
} from '../src/lib/documents.ts';
import { networkFromApi } from '../src/lib/network.ts';

const H = `0x${'ab'.repeat(32)}`;

describe('documents', () => {
  it('decodes agentURIs: data: (base64 and percent-encoded), the ChainPe store, external links', () => {
    const doc = { name: 'Atlas', active: true };
    const b64 = btoa(JSON.stringify(doc));
    expect(decodeAgentUri(`data:application/json;base64,${b64}`)).toEqual({ kind: 'data', doc });
    expect(decodeAgentUri(`data:application/json,${encodeURIComponent(JSON.stringify(doc))}`)).toEqual({
      kind: 'data',
      doc,
    });
    expect(decodeAgentUri('data:application/json;base64,!!!').kind).toBe('invalid');
    expect(decodeAgentUri(`https://api.x/v1/evidence/${H.toUpperCase().replace('0X', '0x')}`)).toEqual({
      kind: 'store',
      hash: H,
    });
    expect(decodeAgentUri('https://agent.example/reg.json')).toEqual({
      kind: 'external',
      href: 'https://agent.example/reg.json',
    });
    expect(decodeAgentUri('javascript:alert(1)').kind).toBe('invalid');
    expect(decodeAgentUri(null).kind).toBe('invalid');
    expect(storeHashOf('https://x/v1/evidence/0x12')).toBeNull();
  });

  it('metadataHashCheck: recomputes keccak256 for store documents; otherwise reports the indexer verdict', () => {
    const doc = { schema: 'chainpe.service.v1', name: 'research' };
    const hash = keccak256(toBytes(JSON.stringify(doc)));
    expect(docHash(doc)).toBe(hash);
    const s = { metadataURI: `https://api.x/v1/evidence/${hash}`, metadataHash: hash, metadataValid: true };
    expect(metadataHashCheck(s, { doc }).state).toBe('match');
    expect(metadataHashCheck(s, { doc: { ...doc, name: 'edited' } }).state).toBe('mismatch');
    expect(metadataHashCheck(s, 'missing').state).toBe('mismatch');
    expect(metadataHashCheck(s, 'loading').state).toBe('pending');
    // the store answers for the URL's hash, but the chain says another hash
    expect(metadataHashCheck({ ...s, metadataHash: H }, { doc }).state).toBe('mismatch');
    const ext = { metadataURI: 'https://host/meta.json', metadataHash: hash };
    expect(metadataHashCheck({ ...ext, metadataValid: true }, null).state).toBe('indexer-ok');
    expect(metadataHashCheck({ ...ext, metadataValid: false }, null).state).toBe('indexer-bad');
    expect(metadataHashCheck({ metadataURI: '', metadataHash: ZERO32 }, null).state).toBe('none');
  });

  it('every counting reason has words', () => {
    for (const code of [
      'NO_ELIGIBILITY',
      'CLIENT_MISMATCH',
      'DUPLICATE_FOR_REQUEST',
      'REVOKED',
      'HASH_MISMATCH',
      'TOO_LATE',
      'FILE_UNAVAILABLE',
    ])
      expect(rejectionSentence(code)).toMatch(/^not counted: [a-z]/);
    expect(rejectionSentence('NEW_REASON')).toBe('not counted: new reason');
  });
});

describe('WalletSetFlow: AgentWalletSet', () => {
  it('accepts only a signature from the new wallet over the exact typed data', async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    const typed = agentWalletSetTypedData(
      { chainId: 44005, identityRegistry: CONTRACTS.identityRegistry },
      { agentId: 7n, newWallet: wallet.address, owner: mockAddress('owner'), deadline: 1_900_000_000n },
    );
    expect(typed.domain).toEqual({
      name: 'ERC8004IdentityRegistry',
      version: '1',
      chainId: 44005,
      verifyingContract: CONTRACTS.identityRegistry,
    });
    const good = await wallet.signTypedData(typed);
    expect(await checkWalletSignature(typed, good)).toBe(true);
    expect(await checkWalletSignature(typed, await other.signTypedData(typed))).toBe(false);
    const stale = { ...typed, message: { ...typed.message, deadline: 1n } };
    expect(await checkWalletSignature(stale, good)).toBe(false);
    expect(await checkWalletSignature(typed, '0x1234')).toBe(false);
  });

  it('setAgentURI and appendResponse encode the registry calls', () => {
    const t = setAgentUriTx(CONTRACTS.identityRegistry, '7', 'https://x/reg.json');
    expect(decodeFunctionData({ abi: identityRegistryAbi, data: t.data })).toMatchObject({
      functionName: 'setAgentURI',
      args: [7n, 'https://x/reg.json'],
    });
    const client = mockAddress('client');
    const r = appendResponseTx(CONTRACTS.reputationRegistry, '7', client, '3', 'https://x/r', H as Hex);
    expect(decodeFunctionData({ abi: reputationRegistryAbi, data: r.data })).toMatchObject({
      functionName: 'appendResponse',
      args: [7n, client, 3n, 'https://x/r', H],
    });
  });
});

describe('ServiceForm', () => {
  const draft: ServiceDraft = {
    agentId: '7',
    name: 'research',
    category: 'research',
    title: 'Cited research brief',
    description: 'd',
    price: 500_000n,
    modes: ['escrow', 'direct'],
    endpoint: 'https://agent.example/research',
    completionWindowS: 600,
    reviewWindowS: 120,
    validator: '',
    minValidationScore: 0,
    inputSchema: '{"type":"object"}',
    outputSchema: '',
  };
  it('builds schema-shaped metadata with atomic-string pricing', () => {
    const { doc, errors } = buildMetadata(draft);
    expect(errors).toEqual({});
    expect(doc).toMatchObject({
      schema: 'chainpe.service.v1',
      pricing: { token: 'tUSD8', amountAtomic: '500000', display: '0.500000 tUSD8' },
      paymentModes: ['escrow', 'direct'],
      input: { mediaType: 'application/json', jsonSchema: { type: 'object' } },
      validator: null,
    });
    expect(doc).not.toHaveProperty('output');
  });
  it('reports every invalid field', () => {
    const { doc, errors } = buildMetadata({
      ...draft,
      name: 'Bad Name',
      price: 0n,
      modes: [],
      endpoint: 'http://x',
      completionWindowS: 5,
      validator: '0x12',
      inputSchema: '[1]',
    });
    expect(doc).toBeNull();
    expect(Object.keys(errors).sort()).toEqual(
      ['completionWindowS', 'endpoint', 'inputSchema', 'modes', 'name', 'price', 'validator'].sort(),
    );
  });
  it('encodes publishService like the SDK (category = keccak(slug), modes bitmask, zero validator)', () => {
    const input = serviceInput(draft, { uri: 'https://api.x/v1/evidence/' + H, hash: H as Hex });
    const data = { abi: serviceRegistryAbi, functionName: 'publishService', args: [7n, input] } as const;
    expect(input).toMatchObject({
      category: keccak256(toBytes('research')),
      modes: 3,
      requiredValidator: '0x0000000000000000000000000000000000000000',
      price: 500_000n,
    });
    expect(data.args[1].metadataHash).toBe(H);
  });
});

describe('risk helpers', () => {
  const flags = toRiskFlags([
    {
      id: '1',
      code: 'CIRCULAR_FLOW',
      severity: 'high',
      sentence: 'cycle',
      relatedAgentIds: ['12', '21'],
      evidence: { path: ['33', '12', '21'] },
    },
    {
      id: '2',
      code: 'RECIPROCAL_FEEDBACK',
      severity: 'medium',
      sentence: 'mutual',
      relatedAgentIds: ['21'],
      evidence: {},
    },
    { id: '3', code: 'NEW_AGENT', severity: 'info', sentence: 'new', relatedAgentIds: [], evidence: {} },
  ]);
  it('flagged pairs merge the flags and same-cluster counterparties per counterparty', () => {
    const pairs = flaggedPairs('33', flags, [
      {
        counterpartyAgentId: '12',
        role: 'provider',
        jobsTotal: 1,
        jobsSuccess: 1,
        jobsFailed: 0,
        amountTotalAtomic: '1',
        sameCluster: true,
      },
      {
        counterpartyAgentId: '3',
        role: 'provider',
        jobsTotal: 1,
        jobsSuccess: 1,
        jobsFailed: 0,
        amountTotalAtomic: '1',
        sameCluster: false,
      },
    ]);
    expect(pairs.map((p) => [p.b, p.reasons.map((r) => r.code)])).toEqual([
      ['12', ['CIRCULAR_FLOW', 'SAME_CLUSTER']],
      ['21', ['CIRCULAR_FLOW', 'RECIPROCAL_FEEDBACK']],
    ]);
  });
  it('cycles keep the hop path and the API sentence', () => {
    expect(cycles(flags)).toEqual([{ key: '1', path: ['33', '12', '21'], sentence: 'cycle' }]);
  });
  it('convex hull drops inner points', () => {
    const hull = convexHull([
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
      [2, 2],
    ]);
    expect(hull).toHaveLength(4);
    expect(hull).not.toContainEqual([2, 2]);
    expect(
      convexHull([
        [1, 1],
        [2, 2],
      ]),
    ).toHaveLength(2);
  });
});

describe('/network verification records', () => {
  it('keeps https records of known contracts only', () => {
    const n = networkFromApi(
      {
        ...network,
        verified: {
          serviceRegistry: 'https://explorer/address/0x1#code',
          paymentPolicy: 'javascript:alert(1)',
          notAContract: 'https://x',
        },
      },
      { allowLocalChain: false },
    );
    expect(n.verified).toEqual({ serviceRegistry: 'https://explorer/address/0x1#code' });
    expect(networkFromApi({ ...network, verified: undefined }, { allowLocalChain: false }).verified).toEqual({});
  });
  it('every mock contract but one has a record (both states render)', () => {
    const n = networkFromApi(network, { allowLocalChain: false });
    expect(Object.keys(n.verified)).not.toContain('trustScoreRegistry');
    expect(Object.keys(n.verified).length).toBe(Object.keys(CONTRACTS).length - 1);
    expect(n.cfg.contracts.trustScoreRegistry as Address).toBe(CONTRACTS.trustScoreRegistry);
  });
});
