import { describe, expect, it } from 'vitest';
import {
  checkArtifact,
  checkFoundryConfig,
  evmVersionsInToml,
  findForbiddenOpcodes,
  instructionCount,
  metadataRanges,
  parseBytecode,
} from '../check-opcodes.ts';

const names = (hex: string) => findForbiddenOpcodes(parseBytecode(hex)).map((h) => `${h.name}@${h.offset}`);
const IPFS_META = 'a2646970667358221220' + 'ab'.repeat(32) + '64736f6c634300081c0033';

describe('findForbiddenOpcodes', () => {
  it('flags each forbidden opcode at an opcode position', () => {
    expect(names('0x5c')).toEqual(['TLOAD@0']);
    expect(names('0x5d')).toEqual(['TSTORE@0']);
    expect(names('0x5e')).toEqual(['MCOPY@0']);
    expect(names('0x4a')).toEqual(['BLOBBASEFEE@0']);
    expect(names('0x49')).toEqual(['BLOBHASH@0']);
  });

  it('runs the TSTORE probe from the network doc §6 step 4', () => {
    // PUSH1 2a PUSH1 00 TSTORE PUSH1 00 TLOAD …
    expect(names('0x602a60005d60005c60005260206000f3')).toEqual(['TSTORE@4', 'TLOAD@7']);
  });

  it('skips PUSH immediates (PUSH1 … PUSH32) and treats PUSH0 as having none', () => {
    expect(names('0x605c')).toEqual([]);
    expect(names('0x7f' + '5d'.repeat(32))).toEqual([]);
    expect(names('0x7f' + '5d'.repeat(32) + '5d')).toEqual(['TSTORE@33']);
    expect(names('0x5f5c')).toEqual(['TLOAD@1']);
  });

  it('tolerates a PUSH truncated at the end of the code', () => {
    expect(names('0x7f5c5c')).toEqual([]);
  });

  it('skips solc CBOR metadata, including metadata embedded mid-code', () => {
    const withMcopyInHash = 'a2646970667358221220' + '5e'.repeat(32) + '64736f6c634300081c0033';
    expect(names('0x00fe' + withMcopyInHash)).toEqual([]);
    expect(names('0x00fe' + withMcopyInHash + '5e')).toEqual([`MCOPY@${2 + 53}`]);
    expect(metadataRanges(parseBytecode('0xfe' + IPFS_META))).toEqual([[1, 54]]);
    expect(names('0xfe' + 'a164736f6c634300081c000a')).toEqual([]);
  });

  it('replaces library link placeholders with zero bytes', () => {
    expect(names('0x73__$0123456789abcdef0123456789abcdef01$__5d')).toEqual(['TSTORE@21']);
  });

  it('rejects malformed hex', () => {
    expect(() => parseBytecode('0x5')).toThrow();
    expect(() => parseBytecode('0xzz')).toThrow();
  });
});

describe('foundry.toml check', () => {
  it('accepts shanghai everywhere', () => {
    expect(
      checkFoundryConfig('[profile.default]\nevm_version = "shanghai"\n[profile.ci]\nevm_version = "shanghai"'),
    ).toEqual([]);
  });

  it('rejects a missing default, cancun anywhere, and ignores comments', () => {
    expect(checkFoundryConfig('[profile.default]\nsrc = "src"')).toHaveLength(1);
    expect(checkFoundryConfig('[profile.default]\nevm_version = "cancun"')).toHaveLength(2);
    expect(
      checkFoundryConfig('[profile.default]\nevm_version = "shanghai"\n[profile.ci]\nevm_version = \'cancun\''),
    ).toHaveLength(1);
    expect(evmVersionsInToml('# evm_version = "cancun"\n[profile.default]\nevm_version = "shanghai" # ok')).toEqual([
      { section: 'profile.default', value: 'shanghai' },
    ]);
  });
});

describe('checkArtifact', () => {
  it('flags the compile target from artifact metadata and bytecode in both sections', () => {
    const errors = checkArtifact('X.json', {
      metadata: { settings: { evmVersion: 'cancun' } },
      bytecode: { object: '0x5d' },
      deployedBytecode: { object: '0x5c' },
    });
    expect(errors).toHaveLength(3);
  });

  it('passes interfaces (no bytecode) and clean shanghai code', () => {
    expect(checkArtifact('I.json', { bytecode: { object: '0x' }, deployedBytecode: { object: '0x' } })).toEqual([]);
    expect(
      checkArtifact('C.json', {
        metadata: { settings: { evmVersion: 'shanghai' } },
        deployedBytecode: { object: '0x6000' + IPFS_META },
      }),
    ).toEqual([]);
  });
});

describe('source-map bounded decoding (M1: string data after code)', () => {
  // code: PUSH1 0x00, STOP, INVALID (3 instructions), then data bytes containing 0x49 ("I") and 0x5d
  const hex = '0x600000fe' + '49' + '5d';

  it('counts one instruction per source map entry', () => {
    expect(instructionCount('1:2:0:-;;3:4:0:i')).toBe(3);
    expect(instructionCount(undefined)).toBeNull();
    expect(instructionCount('')).toBeNull();
  });

  it('ignores data after the mapped instructions but still flags forbidden opcodes inside them', () => {
    expect(findForbiddenOpcodes(parseBytecode(hex)).map((h) => h.name)).toEqual(['BLOBHASH', 'TSTORE']); // no map: strict
    expect(findForbiddenOpcodes(parseBytecode(hex), 3)).toEqual([]);
    expect(findForbiddenOpcodes(parseBytecode('0x60005d00'), 3).map((h) => h.name)).toEqual(['TSTORE']);
  });

  it('checkArtifact uses the source map of each section', () => {
    expect(checkArtifact('S.json', { deployedBytecode: { object: hex, sourceMap: '0:0:0:-;;' } })).toEqual([]);
    expect(checkArtifact('S.json', { deployedBytecode: { object: hex } })).toHaveLength(2);
  });
});
