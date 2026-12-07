/** CLI context: config file, network, keys, SDK construction. Precedence: flag > env > config > default. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { getAddress } from 'viem';
import { ChainPe } from '@chainpe-aevum/sdk';
import { getNetwork, readDeploymentFile, type NetworkConfig } from '@chainpe-aevum/shared';
import { encryptKey, decryptKey, KeyStore } from './keystore.ts';
import { Credentials } from './login.ts';
import { CliError, type Io } from './output.ts';

export interface GlobalOpts {
  network?: string;
  api?: string;
  key?: string;
  json?: boolean;
  yes?: boolean;
  yesSpend?: boolean;
  verbose?: boolean;
}

export interface Config {
  network?: string;
  apiUrl?: string;
  agentId?: string;
  key?: string;
  confirmations?: number;
  /** `chainpe wrap`: what was published for `<network> <target URL>`, so a second run asks nothing */
  wraps?: Record<string, WrapRecord>;
}

export interface WrapRecord {
  name: string;
  category: string;
  description: string;
}

export class Context {
  readonly home: string;
  readonly keys: KeyStore;
  readonly credentials: Credentials;
  /** typed at the prompt; memory only */
  private typedPassphrase?: string;
  constructor(
    readonly env: Record<string, string | undefined>,
    readonly io: Io,
    readonly opts: GlobalOpts,
  ) {
    this.home = env.CHAINPE_HOME ?? join(homedir(), '.chainpe-aevum');
    this.keys = new KeyStore(join(this.home, 'keys'));
    this.credentials = new Credentials(join(this.home, 'credentials.json'));
  }

  get configPath() {
    return join(this.home, 'config.json');
  }

  config(): Config {
    return existsSync(this.configPath) ? (JSON.parse(readFileSync(this.configPath, 'utf8')) as Config) : {};
  }

  saveConfig(c: Config) {
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    writeFileSync(this.configPath, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
  }

  networkId(): 'aevum-testnet' | 'local' {
    const n = this.opts.network ?? this.env.CHAINPE_NETWORK ?? this.config().network ?? 'aevum-testnet';
    if (n === 'aevum') {
      this.io.err('Note: "aevum" is an alias of "aevum-testnet" until a mainnet config exists.');
      return 'aevum-testnet';
    }
    if (n !== 'aevum-testnet' && n !== 'local')
      throw new CliError('VALIDATION_ERROR', `unknown network "${n}" (aevum-testnet | aevum | local)`);
    return n;
  }

  cfg(): NetworkConfig {
    const id = this.networkId();
    const file = this.env.CHAINPE_DEPLOYMENT_FILE;
    return getNetwork(id, { env: this.env, ...(file ? { deployment: readDeploymentFile(file) } : {}) });
  }

  /** flag > env > config > the network's hosted API (none on local). An empty value means: no API. */
  apiUrl(): string | undefined {
    return this.opts.api ?? this.env.CHAINPE_API_URL ?? this.config().apiUrl ?? this.cfg().apiUrl;
  }

  private keySource(): string {
    return this.env.CHAINPE_KEY_SOURCE ?? (this.env.CHAINPE_PRIVATE_KEY ? 'env' : 'keystore');
  }

  /** Address of the selected key without unlocking it; undefined when there is no such key yet. */
  address(name = this.keyName()): `0x${string}` | undefined {
    const pk = this.env.CHAINPE_PRIVATE_KEY;
    if (this.keySource() === 'env')
      return pk && /^0x[0-9a-fA-F]{64}$/.test(pk) ? privateKeyToAccount(pk as `0x${string}`).address : undefined;
    const hit = this.keys.list().find((k) => k.name === name);
    return hit ? getAddress(hit.address) : undefined;
  }

  /** CHAINPE_API_KEY, else the key `chainpe login` stored for this API and this address. */
  apiKey(name = this.keyName()): string | undefined {
    if (this.env.CHAINPE_API_KEY) return this.env.CHAINPE_API_KEY;
    const url = this.apiUrl();
    const address = this.address(name);
    return url && address ? this.credentials.get(url, address) : undefined;
  }

  keyName(): string {
    return this.opts.key ?? this.env.CHAINPE_KEY ?? this.config().key ?? 'default';
  }

  passphrase(): string {
    const p = this.env.CHAINPE_KEY_PASSPHRASE || this.typedPassphrase;
    if (!p) throw new CliError('PASSPHRASE_REQUIRED', 'set CHAINPE_KEY_PASSPHRASE (the passphrase of your key)');
    return p;
  }

  /** Ask for the passphrase when it is not in the environment and there is a terminal. `create`: choose a new one, typed twice. */
  async ensurePassphrase(o: { create?: boolean } = {}): Promise<void> {
    if (this.keySource() !== 'keystore' || this.env.CHAINPE_KEY_PASSPHRASE || this.typedPassphrase) return;
    if (!this.io.ask) return void this.passphrase(); // throws PASSPHRASE_REQUIRED
    const name = this.keyName();
    if (!o.create) {
      this.typedPassphrase = await this.io.ask(`Passphrase of your key "${name}"`, { secret: true });
      return;
    }
    const p = await this.io.ask(
      `Choose a passphrase for your new key "${name}" (8 characters or more; it cannot be reset)`,
      { secret: true },
    );
    if (p.length < 8) throw new CliError('VALIDATION_ERROR', 'the passphrase must be at least 8 characters');
    if ((await this.io.ask('Type it again', { secret: true })) !== p)
      throw new CliError('VALIDATION_ERROR', 'the two passphrases are different; run the command again');
    this.typedPassphrase = p;
  }

  /** The signing account. Decrypted in memory only; never printed. */
  account(name = this.keyName()): PrivateKeyAccount {
    const source = this.keySource();
    if (source === 'env') {
      const pk = this.env.CHAINPE_PRIVATE_KEY;
      if (!pk || !/^0x[0-9a-fA-F]{64}$/.test(pk))
        throw new CliError('VALIDATION_ERROR', 'CHAINPE_PRIVATE_KEY must be 0x + 64 hex');
      this.io.err('Warning: using CHAINPE_PRIVATE_KEY from the environment (CI only). Prefer the encrypted keystore.');
      return privateKeyToAccount(pk as `0x${string}`);
    }
    if (source === 'keychain') {
      throw new CliError(
        'KEYCHAIN_UNAVAILABLE',
        'the OS keychain is not supported in this build (OQ-M3-2): use CHAINPE_KEY_SOURCE=keystore',
      );
    }
    return privateKeyToAccount(decryptKey(this.keys.load(name), this.passphrase()));
  }

  /** New key in the encrypted keystore; `name` may depend on the new address (session keys: `session-<first 8 hex>`). */
  createKey(name: string | ((address: string) => string)): string {
    const pk = generatePrivateKey();
    const ks = encryptKey(
      pk,
      this.passphrase(),
      this.env.CHAINPE_SCRYPT_N ? parseInt(this.env.CHAINPE_SCRYPT_N, 10) : undefined,
    );
    const address = `0x${ks.address}`;
    this.keys.save(typeof name === 'function' ? name(address) : name, ks);
    return address;
  }

  sdk(o: { withAccount?: boolean; keyName?: string } = { withAccount: true }): ChainPe {
    const cfg = this.cfg();
    const agent = this.config().agentId;
    const apiUrl = this.apiUrl();
    const apiKey = this.apiKey(o.keyName);
    return new ChainPe({
      network: cfg,
      ...(o.withAccount !== false ? { account: this.account(o.keyName) } : {}),
      apiUrl: apiUrl ?? '', // '' = no API: the SDK must not fall back to its own default
      ...(apiKey ? { apiKey } : {}),
      ...(agent ? { agentId: BigInt(agent) } : {}),
    });
  }
}

/** "10m" / "90s" / "2h" / "7d" / "600" → seconds. */
export function durationS(v: string): number {
  const m = /^(\d+)([smhd]?)$/.exec(v);
  if (!m) throw new CliError('VALIDATION_ERROR', `duration "${v}" must look like 90s, 10m, 2h, 7d`);
  return parseInt(m[1]!, 10) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2] as '' | 's' | 'm' | 'h' | 'd'];
}
