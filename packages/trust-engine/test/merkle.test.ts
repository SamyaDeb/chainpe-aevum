import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildVectors, VECTORS_FILE } from './gen-merkle-vectors.ts';

describe('evidence Merkle golden vectors', () => {
  it('the committed merkle-vectors.json equals a fresh TS generation (proven in contracts/test/EvidenceMerkle.t.sol)', () => {
    expect(JSON.parse(readFileSync(VECTORS_FILE, 'utf8'))).toEqual(JSON.parse(JSON.stringify(buildVectors())));
  });
});
