// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ChainPeAccessControl} from "./ChainPeAccessControl.sol";

/// @title TrustScoreRegistry
/// @notice On-chain commitments of the off-chain trust engine's latest output per agent (CONTRACT_SPECIFICATION.md §6,
///         TRUST_SCORE_REGISTRY.md). It never moves funds and never authorizes a transfer: PaymentPolicy only reads it to block.
/// @dev Write rules (TRUST_SCORE_REGISTRY.md §2): only SCORER_ROLE commits; score/confidence ≤ 100; the model version must be
///      registered; computedAt strictly increases per agent (out-of-order and replayed writes revert); computedAt ≤ now + 60 s;
///      batches ≤ MAX_BATCH (zkEVM counters); committedAt is set here. Models are write-once. PAUSER_ROLE (from the shared base)
///      has no power here: there is nothing to pause.
contract TrustScoreRegistry is ChainPeAccessControl {
    bytes32 public constant SCORER_ROLE = keccak256("SCORER_ROLE");
    uint256 public constant MAX_BATCH = 50;
    /// @notice how far computedAt may be ahead of block.timestamp (clock skew between the scorer and the chain)
    uint64 public constant MAX_FUTURE_SKEW = 60;

    struct ScoreCommitment {
        uint8 score; // 0..100
        uint8 confidence; // 0..100
        uint32 riskFlags; // bitmask, TRUST_ENGINE.md §6
        uint16 modelVersion; // must be registered
        uint64 computedAt; // when the off-chain engine computed it (strictly increasing per agent)
        uint64 committedAt; // block.timestamp, set by the contract (the input value is ignored)
        bytes32 evidenceRoot; // Merkle root of the evidence set (TRUST_SCORE_REGISTRY.md §3)
    }

    mapping(uint256 => ScoreCommitment) public scores; // agentId => latest
    mapping(uint16 => bytes32) public modelSpecHash; // modelVersion => keccak256(canonical model spec JSON)

    event ScoreCommitted(
        uint256 indexed agentId,
        uint16 indexed modelVersion,
        uint8 score,
        uint8 confidence,
        uint32 riskFlags,
        uint64 computedAt,
        bytes32 evidenceRoot
    );
    event ModelRegistered(uint16 indexed modelVersion, bytes32 specHash);

    error UnknownModel(uint16 modelVersion);
    error ModelExists(uint16 modelVersion);
    error InvalidModel();
    error ScoreOutOfRange();
    error StaleCommitment(uint64 lastComputedAt, uint64 computedAt);
    error FutureCommitment();
    error BatchTooLarge();
    error LengthMismatch();

    constructor() ChainPeAccessControl(msg.sender) {}

    /// @notice Register a model version's spec hash. Write-once per version; version 0 and a zero hash are invalid
    ///         (a zero hash would read as "unregistered").
    function registerModel(uint16 modelVersion, bytes32 specHash) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (modelVersion == 0 || specHash == bytes32(0)) revert InvalidModel();
        if (modelSpecHash[modelVersion] != bytes32(0)) revert ModelExists(modelVersion);
        modelSpecHash[modelVersion] = specHash;
        emit ModelRegistered(modelVersion, specHash);
    }

    function commitScore(uint256 agentId, ScoreCommitment calldata c) external onlyRole(SCORER_ROLE) {
        _commit(agentId, c);
    }

    /// @notice Commit up to MAX_BATCH scores in one transaction. Any invalid entry reverts the whole batch.
    function commitScores(uint256[] calldata agentIds, ScoreCommitment[] calldata cs) external onlyRole(SCORER_ROLE) {
        uint256 n = agentIds.length;
        if (n != cs.length) revert LengthMismatch();
        if (n > MAX_BATCH) revert BatchTooLarge();
        for (uint256 i = 0; i < n; ++i) {
            _commit(agentIds[i], cs[i]);
        }
    }

    function getScore(uint256 agentId) external view returns (ScoreCommitment memory) {
        return scores[agentId];
    }

    /// @notice computedAt != 0 && block.timestamp − computedAt ≤ maxAge. A commitment computed up to 60 s ahead of the
    ///         chain clock (allowed by FutureCommitment) has age 0.
    function isFresh(uint256 agentId, uint32 maxAge) external view returns (bool) {
        uint64 at = scores[agentId].computedAt;
        if (at == 0) return false;
        if (at >= block.timestamp) return true;
        return block.timestamp - at <= maxAge;
    }

    function _commit(uint256 agentId, ScoreCommitment calldata c) internal {
        if (c.score > 100 || c.confidence > 100) revert ScoreOutOfRange();
        if (modelSpecHash[c.modelVersion] == bytes32(0)) revert UnknownModel(c.modelVersion);
        uint64 last = scores[agentId].computedAt;
        if (c.computedAt <= last) revert StaleCommitment(last, c.computedAt);
        if (c.computedAt > block.timestamp + MAX_FUTURE_SKEW) revert FutureCommitment();
        scores[agentId] = ScoreCommitment({
            score: c.score,
            confidence: c.confidence,
            riskFlags: c.riskFlags,
            modelVersion: c.modelVersion,
            computedAt: c.computedAt,
            committedAt: uint64(block.timestamp),
            evidenceRoot: c.evidenceRoot
        });
        emit ScoreCommitted(agentId, c.modelVersion, c.score, c.confidence, c.riskFlags, c.computedAt, c.evidenceRoot);
    }
}
