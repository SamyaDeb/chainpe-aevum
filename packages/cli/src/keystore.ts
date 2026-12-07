/**
 * Encrypted keystore: Web3 secret-storage v3, scrypt (N = 2^17, r = 8, p = 1), AES-128-CTR,
 * mac = keccak256(derivedKey[16..32] ‖ ciphertext). Files in $CHAINPE_HOME/keys/<name>.json (mode 0600). Private keys are decrypted in
 * memory for signing only; there is no command that prints one.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ChainPeError } from '@chainpe-aevum/shared';

export const SCRYPT = { n: 1 << 17, r: 8, p: 1, dklen: 32 } as const;

export interface KeystoreV3 {
  version: 3;
  id: string;
  address: string; // lower-case, no 0x (v3 convention)
  crypto: {
    cipher: 'aes-128-ctr';
    ciphertext: string;
    cipherparams: { iv: string };
    kdf: 'scrypt';
    kdfparams: { n: number; r: number; p: number; dklen: number; salt: string };
    mac: string;
  };
}

function derive(pass: string, salt: Buffer, n: number, r: number, p: number, dklen: number): Buffer {
  return scryptSync(Buffer.from(pass.normalize('NFKC'), 'utf8'), salt, dklen, {
    N: n,
    r,
    p,
    maxmem: 256 * n * r + 1024 * 1024,
  });
}

export function encryptKey(privateKey: Hex, passphrase: string, n: number = SCRYPT.n): KeystoreV3 {
  if (passphrase.length < 8) throw new ChainPeError('VALIDATION_ERROR', 'passphrase must be at least 8 characters');
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const dk = derive(passphrase, salt, n, SCRYPT.r, SCRYPT.p, SCRYPT.dklen);
  const c = createCipheriv('aes-128-ctr', dk.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([c.update(Buffer.from(privateKey.slice(2), 'hex')), c.final()]);
  const mac = keccak256(Buffer.concat([dk.subarray(16, 32), ciphertext])).slice(2);
  dk.fill(0);
  return {
    version: 3,
    id: randomUUID(),
    address: privateKeyToAccount(privateKey).address.slice(2).toLowerCase(),
    crypto: {
      cipher: 'aes-128-ctr',
      ciphertext: ciphertext.toString('hex'),
      cipherparams: { iv: iv.toString('hex') },
      kdf: 'scrypt',
      kdfparams: { n, r: SCRYPT.r, p: SCRYPT.p, dklen: SCRYPT.dklen, salt: salt.toString('hex') },
      mac,
    },
  };
}

export function decryptKey(ks: KeystoreV3, passphrase: string): Hex {
  const k = ks.crypto.kdfparams;
  const dk = derive(passphrase, Buffer.from(k.salt, 'hex'), k.n, k.r, k.p, k.dklen);
  const ct = Buffer.from(ks.crypto.ciphertext, 'hex');
  const mac = Buffer.from(keccak256(Buffer.concat([dk.subarray(16, 32), ct])).slice(2), 'hex');
  if (!timingSafeEqual(mac, Buffer.from(ks.crypto.mac, 'hex'))) {
    dk.fill(0);
    throw new ChainPeError('WRONG_PASSPHRASE', 'wrong passphrase for this keystore');
  }
  const d = createDecipheriv('aes-128-ctr', dk.subarray(0, 16), Buffer.from(ks.crypto.cipherparams.iv, 'hex'));
  const pk = Buffer.concat([d.update(ct), d.final()]);
  dk.fill(0);
  const hex = `0x${pk.toString('hex')}` as Hex;
  pk.fill(0);
  return hex;
}

export class KeyStore {
  constructor(readonly dir: string) {}

  private file(name: string) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name))
      throw new ChainPeError('VALIDATION_ERROR', 'key name: 1..32 of [a-zA-Z0-9_-]');
    return join(this.dir, `${name}.json`);
  }

  save(name: string, ks: KeystoreV3) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = this.file(name);
    if (existsSync(f)) throw new ChainPeError('KEY_EXISTS', `key "${name}" already exists`);
    writeFileSync(f, JSON.stringify(ks, null, 2), { mode: 0o600 });
    chmodSync(f, 0o600);
  }

  load(name: string): KeystoreV3 {
    const f = this.file(name);
    if (!existsSync(f)) throw new ChainPeError('KEY_NOT_FOUND', `no key "${name}" (run 'chainpe keys new ${name}')`);
    return JSON.parse(readFileSync(f, 'utf8')) as KeystoreV3;
  }

  list(): Array<{ name: string; address: string }> {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => ({
        name: f.slice(0, -5),
        address: `0x${(JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as KeystoreV3).address}`,
      }));
  }

  remove(name: string) {
    rmSync(this.file(name));
  }
}
