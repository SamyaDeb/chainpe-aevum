import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ChainPeError, NetworkNotConfigured } from '../src/errors.ts';
import {
  defaultDeploymentFile,
  explorerLink,
  getNetwork,
  isLoopbackUrl,
  paymentToken,
  readDeploymentFile,
  requireContract,
  type DeploymentFile,
} from '../src/networks/index.ts';

const A1 = '0x1111111111111111111111111111111111111111';
const A2 = '0x2222222222222222222222222222222222222222';
const deployment = (over: Partial<DeploymentFile> = {}): DeploymentFile => ({
  network: 'aevum-testnet',
  chainId: 44005,
  deployedAtBlock: 123,
  erc8004Canonical: false,
  identityTemporary: true,
  contracts: { serviceRegistry: { address: A1, tx: '0x' } as never, identityRegistry: { proxy: A2 } },
  ...over,
});

describe('getNetwork', () => {
  it('aevum-testnet defaults match the spec', () => {
    const n = getNetwork('aevum-testnet', { env: {}, deployment: null });
    expect(n.chainId).toBe(44005);
    expect(n.caip2).toBe('eip155:44005');
    expect(n.rpcUrl).toBe('https://rpc-test.qday.info');
    expect(n.confirmations).toBe(3);
    expect(n.evmVersion).toBe('shanghai');
    expect(paymentToken(n)).toMatchObject({
      symbol: 'tUSD8',
      address: '0x456569838f1d43009A91ebA4263147Afd7233483',
      decimals: 6,
      eip712: { name: 'tUSD8', version: '2' },
    });
    expect(n.contracts).toEqual({ erc8004Canonical: false });
  });

  it('apiUrl: hosted API on aevum-testnet only; env wins, empty = none; no default with an RPC on this machine', () => {
    const api = (id: string, env: Record<string, string>) =>
      getNetwork(id, { env: { CHAINPE_TOKEN_ADDRESS: A1, ...env }, deployment: null }).apiUrl;
    expect(api('aevum-testnet', {})).toBe('https://aevum.189-72-154-215.sslip.io/v1');
    expect(api('local', {})).toBeUndefined();
    expect(api('aevum-testnet', { CHAINPE_API_URL: ' https://x.example/v1 ' })).toBe('https://x.example/v1');
    expect(api('local', { CHAINPE_API_URL: 'http://127.0.0.1:8080/v1' })).toBe('http://127.0.0.1:8080/v1');
    expect(api('aevum-testnet', { CHAINPE_API_URL: '' })).toBeUndefined();
    expect(api('aevum-testnet', { AEVUM_RPC_URL: 'http://127.0.0.1:8545' })).toBeUndefined();
    expect(api('aevum-testnet', { AEVUM_RPC_URL: 'https://rpc.example' })).toMatch(/sslip/);
    expect(['http://localhost:1', 'http://127.1.2.3', 'http://[::1]:2'].map(isLoopbackUrl)).toEqual([true, true, true]);
    expect(['https://localhost.example', 'https://127.0.0.1.example', 'nope'].map(isLoopbackUrl)).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('npm bundles: the embedded deployment replaces the file on disk; a network without one is not deployed', () => {
    vi.stubGlobal('__CHAINPE_DEPLOYMENTS__', { 'aevum-testnet': deployment() });
    expect(getNetwork('aevum-testnet', { env: {} }).contracts.serviceRegistry).toBe(A1);
    expect(getNetwork('local', { env: { CHAINPE_TOKEN_ADDRESS: A1 } }).contracts.serviceRegistry).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("aevum-testnet ERC-4337: EntryPoint v0.7 and QDay's bundler; local has none", () => {
    const n = getNetwork('aevum-testnet', { env: {}, deployment: null });
    expect(n.infra.erc4337).toMatchObject({
      entryPoint: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
      bundlerUrl: 'https://bundler.qday.info',
    });
    expect(getNetwork('local', { env: { CHAINPE_TOKEN_ADDRESS: A1 }, deployment: null }).infra.erc4337).toBeUndefined();
  });

  it('defaults to CHAINPE_NETWORK, then aevum-testnet', () => {
    expect(getNetwork(undefined, { env: {}, deployment: null }).id).toBe('aevum-testnet');
    const l = getNetwork(undefined, { env: { CHAINPE_NETWORK: 'local', CHAINPE_TOKEN_ADDRESS: A1 }, deployment: null });
    expect(l.id).toBe('local');
    expect(l.chainId).toBe(31337);
  });

  it('throws NetworkNotConfigured for an unknown network', () => {
    expect(() => getNetwork('mainnet', { env: {} })).toThrow(NetworkNotConfigured);
  });

  it('loads addresses from the deployment file (address or proxy)', () => {
    const n = getNetwork('aevum-testnet', { env: {}, deployment: deployment() });
    expect(n.contracts.serviceRegistry).toBe(A1);
    expect(n.contracts.identityRegistry).toBe(A2);
    expect(n.contracts.deployedAtBlock).toBe(123);
    expect(n.contracts.identityTemporary).toBe(true);
    expect(n.contracts.chainPePayment).toBeUndefined();
  });

  it('identityShared comes from the deployment file only when it is true', () => {
    expect(getNetwork('aevum-testnet', { env: {}, deployment: deployment() }).contracts.identityShared).toBeUndefined();
    const n = getNetwork('aevum-testnet', { env: {}, deployment: deployment({ identityShared: true }) });
    expect(n.contracts.identityShared).toBe(true);
    expect(n.infra.identityRegistry).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it('verified: explorer records for deployed contracts from the file; an env address override drops its record', () => {
    const v = {
      serviceRegistry: 'https://explorer/address/1#code',
      identityRegistry: 'https://explorer/address/2#code',
      chainPePayment: 'https://explorer/address/3#code', // not deployed in this file
      paymentPolicy: 'http://insecure',
    };
    const n = getNetwork('aevum-testnet', { env: {}, deployment: deployment({ verified: v }) });
    expect(n.contracts.verified).toEqual({
      serviceRegistry: 'https://explorer/address/1#code',
      identityRegistry: 'https://explorer/address/2#code',
    });
    const o = getNetwork('aevum-testnet', {
      env: { CHAINPE_SERVICE_REGISTRY_ADDRESS: A2, CHAINPE_IDENTITY_REGISTRY_ADDRESS: A2 },
      deployment: deployment({ verified: v }),
    });
    expect(o.contracts.verified).toEqual({ identityRegistry: 'https://explorer/address/2#code' }); // same address kept
    expect(getNetwork('aevum-testnet', { env: {}, deployment: deployment() }).contracts.verified).toBeUndefined();
  });

  it('env overrides beat the deployment file and the definition', () => {
    const n = getNetwork('aevum-testnet', {
      env: {
        AEVUM_RPC_URL: 'https://rpc.example',
        AEVUM_RPC_URL_FALLBACK: 'https://rpc2.example',
        AEVUM_WS_URL: 'wss://ws.example',
        CHAINPE_CONFIRMATIONS: '5',
        CHAINPE_SERVICE_REGISTRY_ADDRESS: A2.toLowerCase(),
        CHAINPE_PAYMENT_ADDRESS: '  ',
      },
      deployment: deployment(),
    });
    expect(n.rpcUrl).toBe('https://rpc.example');
    expect(n.rpcFallbackUrl).toBe('https://rpc2.example');
    expect(n.wsUrl).toBe('wss://ws.example');
    expect(n.confirmations).toBe(5);
    expect(n.contracts.serviceRegistry).toBe(A2);
    expect(n.contracts.chainPePayment).toBeUndefined(); // blank env = unset
  });

  it('rejects invalid env values', () => {
    for (const c of ['0', '-1', 'x', '1.5', '99999']) {
      expect(() => getNetwork('aevum-testnet', { env: { CHAINPE_CONFIRMATIONS: c }, deployment: null })).toThrow(
        /CHAINPE_CONFIRMATIONS/,
      );
    }
    expect(() => getNetwork('aevum-testnet', { env: { CHAINPE_PAYMENT_ADDRESS: '0x1234' }, deployment: null })).toThrow(
      /CHAINPE_PAYMENT_ADDRESS is not an address/,
    );
    expect(() => getNetwork('aevum-testnet', { env: { CHAINPE_TOKEN_ADDRESS: 'nope' }, deployment: null })).toThrow(
      /CHAINPE_TOKEN_ADDRESS/,
    );
  });

  it('rejects a deployment file for another chain or network', () => {
    expect(() => getNetwork('aevum-testnet', { env: {}, deployment: deployment({ chainId: 31337 }) })).toThrow(
      /deployment file is for/,
    );
    expect(() => getNetwork('aevum-testnet', { env: {}, deployment: deployment({ network: 'local' }) })).toThrow(
      ChainPeError,
    );
  });

  it('require: throws the spec message for a missing contract', () => {
    expect(() =>
      getNetwork('aevum-testnet', {
        env: {},
        deployment: deployment(),
        require: ['serviceRegistry', 'chainPePayment'],
      }),
    ).toThrow(
      'chainPePayment is not deployed on aevum-testnet yet. Run the deploy script or set CHAINPE_PAYMENT_ADDRESS.',
    );
    const n = getNetwork('aevum-testnet', { env: {}, deployment: deployment(), require: ['serviceRegistry'] });
    expect(requireContract(n, 'serviceRegistry')).toBe(A1);
  });

  it('local: the token address must come from the deployment or env', () => {
    expect(() => getNetwork('local', { env: {}, deployment: null })).toThrow(
      'tUSD8 is not deployed on local yet. Run the deploy script or set CHAINPE_TOKEN_ADDRESS.',
    );
    const fromFile = getNetwork('local', {
      env: { LOCAL_RPC_URL: 'http://127.0.0.1:9545', AEVUM_RPC_URL: 'https://ignored', AEVUM_WS_URL: 'wss://ignored' },
      deployment: { network: 'local', chainId: 31337, token: { address: A1 } },
    });
    expect(paymentToken(fromFile).address).toBe(A1);
    expect(fromFile.rpcUrl).toBe('http://127.0.0.1:9545');
    expect(fromFile.wsUrl).toBeUndefined();
    expect(explorerLink(fromFile, 'tx', '0xab')).toBe('');
  });

  it('paymentToken throws when none is configured', () => {
    const n = getNetwork('aevum-testnet', { env: {}, deployment: null });
    expect(() => paymentToken({ ...n, paymentTokens: [] })).toThrow(NetworkNotConfigured);
    expect(explorerLink(n, 'address', A1)).toBe(`https://explorer-test.qday.info/address/${A1}`);
  });
});

describe('deployment files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('defaultDeploymentFile points at contracts/deployments/<id>.json', () => {
    expect(defaultDeploymentFile('aevum-testnet')).toMatch(/contracts\/deployments\/aevum-testnet\.json$/);
  });

  it('missing file = nothing deployed; bad JSON = DEPLOYMENT_INVALID; CHAINPE_DEPLOYMENT_FILE is read', () => {
    expect(readDeploymentFile(join(dir, 'none.json'))).toBeNull();
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{');
    expect(() => readDeploymentFile(bad)).toThrow(/cannot parse/);
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify(deployment()));
    const n = getNetwork('aevum-testnet', { env: { CHAINPE_DEPLOYMENT_FILE: good } });
    expect(n.contracts.serviceRegistry).toBe(A1);
  });
});
