// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// the evidence Merkle tree built in TypeScript (packages/trust-engine/src/merkle.ts) is OpenZeppelin-compatible.
/// Golden vectors: packages/trust-engine/test/merkle-vectors.json (TE-02, TE-07, TE-13, TE-12 evidence + 1/2/3-leaf trees).
/// For every leaf: the leaf hash recomputed here from (kind, id, agentId, weight1e6, contribution1e6) with abi.encode equals the
/// TS leaf, and MerkleProof.verify(proof, root, leaf) holds; a tampered leaf fails.
contract EvidenceMerkleTest is Test {
    uint256[] internal agentIds;
    bytes32[] internal roots;
    uint256[] internal kinds;
    bytes32[] internal ids;
    uint256[] internal weights;
    int256[] internal contribs;
    uint256[] internal leafAgent;
    bytes32[] internal leaves;
    uint256[] internal offsets;
    uint256[] internal lengths;
    bytes32[] internal proofs;

    function setUp() public {
        string memory json = vm.readFile("../packages/trust-engine/test/merkle-vectors.json");
        agentIds = vm.parseJsonUintArray(json, ".agentIds");
        roots = vm.parseJsonBytes32Array(json, ".roots");
        kinds = vm.parseJsonUintArray(json, ".kinds");
        ids = vm.parseJsonBytes32Array(json, ".ids");
        weights = vm.parseJsonUintArray(json, ".weights");
        contribs = vm.parseJsonIntArray(json, ".contributions");
        leafAgent = vm.parseJsonUintArray(json, ".leafAgent");
        leaves = vm.parseJsonBytes32Array(json, ".leaves");
        offsets = vm.parseJsonUintArray(json, ".proofOffsets");
        lengths = vm.parseJsonUintArray(json, ".proofLengths");
        proofs = vm.parseJsonBytes32Array(json, ".proofs");
    }

    function _leaf(uint256 i, int64 delta) internal view returns (bytes32) {
        return keccak256(
            abi.encode(uint8(kinds[i]), ids[i], agentIds[leafAgent[i]], uint32(weights[i]), int64(contribs[i]) + delta)
        );
    }

    function _proof(uint256 i) internal view returns (bytes32[] memory p) {
        p = new bytes32[](lengths[i]);
        for (uint256 j = 0; j < lengths[i]; ++j) {
            p[j] = proofs[offsets[i] + j];
        }
    }

    function test_tsProofsVerifyWithOpenZeppelin() public view {
        assertGt(leaves.length, 100);
        assertEq(roots.length, agentIds.length);
        for (uint256 i = 0; i < leaves.length; ++i) {
            bytes32 leaf = _leaf(i, 0);
            assertEq(leaf, leaves[i], "TS leaf != Solidity abi.encode leaf");
            bytes32[] memory p = _proof(i);
            bytes32 root = roots[leafAgent[i]];
            assertTrue(MerkleProof.verify(p, root, leaf), "TS proof does not verify");
            assertFalse(MerkleProof.verify(p, root, _leaf(i, 1)), "tampered leaf verified");
        }
    }

    function test_singleLeafTreeRootIsTheLeaf() public view {
        // vector set 4 = the 1-leaf tree (gen-merkle-vectors.ts)
        for (uint256 i = 0; i < leaves.length; ++i) {
            if (leafAgent[i] == 4) {
                assertEq(lengths[i], 0);
                assertEq(roots[4], leaves[i]);
            }
        }
    }
}
