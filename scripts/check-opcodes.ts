/**
 * Aevum compatibility check.
 *
 * Aevum (cdk-erigon validium) rejects Cancun opcodes. This script fails when:
 *   1. contracts/foundry.toml has no evm_version, or any evm_version other than "shanghai";
 *   2. FOUNDRY_EVM_VERSION is set to anything other than "shanghai" (it overrides foundry.toml);
 *   3. any artifact in contracts/out was compiled for another EVM version (artifact metadata);
 *   4. any artifact's runtime or creation bytecode contains a forbidden opcode at an opcode position
 *      (PUSH immediates and solc CBOR metadata are skipped). When the artifact has a solc source map (one entry per
 *      instruction), only that many instructions are decoded: bytes after them are data (long string literals, and
 *      in creation code the embedded runtime, which is checked on its own), not opcodes. Without a source map every
 *      byte is decoded (stricter).
 *
 * Usage: tsx scripts/check-opcodes.ts [--out contracts/out] [--config contracts/foundry.toml]
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_EVM_VERSION = 'shanghai';

export const FORBIDDEN_OPCODES: ReadonlyMap<number, string> = new Map([
  [0x5c, 'TLOAD'],
  [0x5d, 'TSTORE'],
  [0x5e, 'MCOPY'],
  [0x4a, 'BLOBBASEFEE'],
  [0x49, 'BLOBHASH'],
]);

export interface OpcodeHit {
  offset: number;
  opcode: number;
  name: string;
}

/** solc CBOR metadata blobs (ipfs, bzzr0/1, or none), each ending in its own 2-byte length. */
const METADATA_PATTERNS: readonly RegExp[] = [
  /a264697066735822[0-9a-f]{68}64736f6c6343[0-9a-f]{6}0033/g, // {ipfs, solc}
  /a265627a7a72(?:30|31)5820[0-9a-f]{64}64736f6c6343[0-9a-f]{6}0032/g, // {bzzr0|bzzr1, solc}
  /a164736f6c6343[0-9a-f]{6}000a/g, // {solc} (bytecode_hash = "none")
];

/** Parse a hex bytecode string. Library link placeholders (__$…$__) become zero bytes. */
export function parseBytecode(hex: string): Uint8Array {
  let h = hex.startsWith('0x') ? hex.slice(2) : hex;
  h = h.replace(/__\$[0-9a-fA-F]{34}\$__/g, '0'.repeat(40));
  if (h.length % 2 !== 0 || /[^0-9a-fA-F]/.test(h)) throw new Error('invalid bytecode hex');
  return Uint8Array.from(Buffer.from(h, 'hex'));
}

/** Byte ranges [start, end) that are solc metadata, not code. */
export function metadataRanges(code: Uint8Array): Array<[number, number]> {
  const hex = Buffer.from(code).toString('hex');
  const ranges: Array<[number, number]> = [];
  for (const pattern of METADATA_PATTERNS) {
    for (const m of hex.matchAll(pattern)) {
      if (m.index % 2 !== 0) continue; // not byte-aligned
      ranges.push([m.index / 2, (m.index + m[0].length) / 2]);
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** Number of instructions described by a solc source map ("s:l:f:j;…", one entry per instruction); null if absent. */
export function instructionCount(sourceMap: string | undefined): number | null {
  if (!sourceMap) return null;
  return sourceMap.split(';').length;
}

/**
 * Linear disassembly: report forbidden opcodes at opcode positions only.
 * `maxInstructions` (from the source map) stops decoding where solc's code ends and its data begins.
 */
export function findForbiddenOpcodes(code: Uint8Array, maxInstructions: number | null = null): OpcodeHit[] {
  const skip = metadataRanges(code);
  const hits: OpcodeHit[] = [];
  let i = 0;
  let decoded = 0;
  while (i < code.length && (maxInstructions === null || decoded < maxInstructions)) {
    const range = skip.find(([start, end]) => i >= start && i < end);
    if (range) {
      i = range[1];
      continue;
    }
    const op = code[i]!;
    const name = FORBIDDEN_OPCODES.get(op);
    if (name) hits.push({ offset: i, opcode: op, name });
    // PUSH1 (0x60) … PUSH32 (0x7f) carry 1…32 immediate bytes. PUSH0 (0x5f) carries none.
    i += op >= 0x60 && op <= 0x7f ? op - 0x5f + 1 : 1;
    decoded++;
  }
  return hits;
}

/** All evm_version values assigned in a foundry.toml, with the section they appear in. */
export function evmVersionsInToml(toml: string): Array<{ section: string; value: string }> {
  const found: Array<{ section: string; value: string }> = [];
  let section = '';
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1]!.trim();
      continue;
    }
    const kv = /^evm_version\s*=\s*["']([^"']*)["']$/.exec(line);
    if (kv) found.push({ section, value: kv[1]! });
    else if (/^evm_version\s*=/.test(line)) found.push({ section, value: line.split('=')[1]!.trim() });
  }
  return found;
}

export function checkFoundryConfig(toml: string): string[] {
  const errors: string[] = [];
  const versions = evmVersionsInToml(toml);
  if (!versions.some((v) => v.section === 'profile.default' && v.value === REQUIRED_EVM_VERSION)) {
    errors.push(`foundry.toml: [profile.default] must set evm_version = "${REQUIRED_EVM_VERSION}"`);
  }
  for (const v of versions) {
    if (v.value !== REQUIRED_EVM_VERSION) {
      errors.push(`foundry.toml: [${v.section}] sets evm_version = ${JSON.stringify(v.value)} (must be "shanghai")`);
    }
  }
  return errors;
}

interface Artifact {
  bytecode?: { object?: string; sourceMap?: string };
  deployedBytecode?: { object?: string; sourceMap?: string };
  metadata?: { settings?: { evmVersion?: string }; compiler?: { version?: string } };
}

function listArtifacts(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry !== 'build-info') files.push(...listArtifacts(p));
    } else if (entry.endsWith('.json')) {
      files.push(p);
    }
  }
  return files.sort();
}

export function checkArtifact(name: string, artifact: Artifact): string[] {
  const errors: string[] = [];
  const evm = artifact.metadata?.settings?.evmVersion;
  if (evm !== undefined && evm !== REQUIRED_EVM_VERSION) {
    errors.push(`${name}: compiled for evmVersion "${evm}" (must be "shanghai")`);
  }
  for (const [kind, part] of [
    ['runtime', artifact.deployedBytecode],
    ['creation', artifact.bytecode],
  ] as const) {
    const obj = part?.object;
    if (!obj || obj === '0x') continue;
    for (const hit of findForbiddenOpcodes(parseBytecode(obj), instructionCount(part?.sourceMap))) {
      const hex = `0x${hit.opcode.toString(16).toUpperCase()}`;
      errors.push(`${name}: ${kind} bytecode has ${hit.name} (${hex}) at offset ${hit.offset}`);
    }
  }
  return errors;
}

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

function main(): number {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const configPath = resolve(arg('--config', join(root, 'contracts/foundry.toml')));
  const outDir = resolve(arg('--out', join(root, 'contracts/out')));
  const errors: string[] = [];

  if (!existsSync(configPath)) errors.push(`missing ${configPath}`);
  else errors.push(...checkFoundryConfig(readFileSync(configPath, 'utf8')));

  const envEvm = process.env['FOUNDRY_EVM_VERSION'];
  if (envEvm !== undefined && envEvm !== REQUIRED_EVM_VERSION) {
    errors.push(`FOUNDRY_EVM_VERSION=${envEvm} overrides foundry.toml (must be unset or "shanghai")`);
  }

  if (!existsSync(outDir)) {
    errors.push(`no artifacts at ${outDir}: run \`forge build\` first`);
  } else {
    const artifacts = listArtifacts(outDir);
    let withCode = 0;
    for (const file of artifacts) {
      const artifact = JSON.parse(readFileSync(file, 'utf8')) as Artifact;
      if (artifact.deployedBytecode?.object && artifact.deployedBytecode.object !== '0x') withCode++;
      errors.push(...checkArtifact(relative(outDir, file), artifact));
    }
    console.log(
      `check-opcodes: scanned ${artifacts.length} artifacts (${withCode} with bytecode) in ${relative(root, outDir)}`,
    );
  }

  if (errors.length > 0) {
    for (const e of errors) console.error(`FAIL ${e}`);
    console.error(`check-opcodes: ${errors.length} problem(s). Aevum rejects TLOAD/TSTORE/MCOPY/BLOBBASEFEE/BLOBHASH.`);
    return 1;
  }
  console.log(`check-opcodes: OK (evm_version = "${REQUIRED_EVM_VERSION}", no forbidden opcodes)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
