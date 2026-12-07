// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {ChainPeAccessControl} from "../src/ChainPeAccessControl.sol";
import {TrustScoreRegistry} from "../src/TrustScoreRegistry.sol";

/// TrustScoreRegistry / SC-TSR-1..8: every error, the batch
/// at 50/51, out-of-order replay, committedAt set by the contract, isFresh; invariant: computedAt strictly increases per agent.
contract TrustScoreRegistryTest is Test {
    TrustScoreRegistry internal reg;
    address internal admin = address(this);
    address internal scorer = makeAddr("scorer");
    address internal stranger = makeAddr("stranger");
    bytes32 internal constant SPEC_V1 = 0x432c6a31c84554f5cd84764beb3f971b25246697eb40086e92bc1be1bcf3e4cf;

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

    function setUp() public {
        vm.warp(1_800_000_000);
        reg = new TrustScoreRegistry();
        reg.registerModel(1, SPEC_V1);
        reg.grantRole(reg.SCORER_ROLE(), scorer);
    }

    function _c(uint8 score, uint8 conf, uint64 at)
        internal
        pure
        returns (TrustScoreRegistry.ScoreCommitment memory c)
    {
        c = TrustScoreRegistry.ScoreCommitment({
            score: score,
            confidence: conf,
            riskFlags: 1 << 6,
            modelVersion: 1,
            computedAt: at,
            committedAt: 12345, // ignored: the contract sets committedAt
            evidenceRoot: keccak256(abi.encode(score, conf, at))
        });
    }

    // ---- SC-TSR-1 roles
    function test_roles_deployerIsAdmin_scorerOnlyCommits() public {
        assertTrue(reg.hasRole(reg.DEFAULT_ADMIN_ROLE(), admin));
        assertEq(reg.SCORER_ROLE(), keccak256("SCORER_ROLE"));
        assertEq(reg.MAX_BATCH(), 50);
        TrustScoreRegistry.ScoreCommitment memory c = _c(50, 10, uint64(block.timestamp));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, reg.SCORER_ROLE()
            )
        );
        vm.prank(stranger);
        reg.commitScore(1, c);
        uint256[] memory ids = new uint256[](0);
        TrustScoreRegistry.ScoreCommitment[] memory cs = new TrustScoreRegistry.ScoreCommitment[](0);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, reg.SCORER_ROLE())
        );
        reg.commitScores(ids, cs); // the admin is not a scorer
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, scorer, reg.DEFAULT_ADMIN_ROLE()
            )
        );
        vm.prank(scorer);
        reg.registerModel(2, SPEC_V1);
        bytes32 adminRole = reg.DEFAULT_ADMIN_ROLE();
        vm.expectRevert(ChainPeAccessControl.CannotRenounceAdmin.selector);
        reg.renounceRole(adminRole, admin);
    }

    function test_revokeScorer_takesEffectImmediately() public {
        reg.revokeRole(reg.SCORER_ROLE(), scorer);
        TrustScoreRegistry.ScoreCommitment memory c = _c(50, 10, uint64(block.timestamp));
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, scorer, reg.SCORER_ROLE())
        );
        vm.prank(scorer);
        reg.commitScore(1, c);
    }

    // ---- SC-TSR-2 model registration (write-once)
    function test_registerModel_writeOnce_andValidated() public {
        vm.expectEmit(true, false, false, true);
        emit ModelRegistered(2, bytes32(uint256(2)));
        reg.registerModel(2, bytes32(uint256(2)));
        assertEq(reg.modelSpecHash(2), bytes32(uint256(2)));
        vm.expectRevert(abi.encodeWithSelector(TrustScoreRegistry.ModelExists.selector, uint16(1)));
        reg.registerModel(1, bytes32(uint256(9)));
        vm.expectRevert(TrustScoreRegistry.InvalidModel.selector);
        reg.registerModel(0, bytes32(uint256(9)));
        vm.expectRevert(TrustScoreRegistry.InvalidModel.selector);
        reg.registerModel(3, bytes32(0));
        assertEq(reg.modelSpecHash(1), SPEC_V1);
    }

    // ---- SC-TSR-3 commit: stored, event, committedAt by the contract
    function test_commitScore_storesAndEmits() public {
        TrustScoreRegistry.ScoreCommitment memory c = _c(77, 62, uint64(block.timestamp - 5));
        vm.expectEmit(true, true, false, true);
        emit ScoreCommitted(7, 1, 77, 62, 1 << 6, c.computedAt, c.evidenceRoot);
        vm.prank(scorer);
        reg.commitScore(7, c);
        TrustScoreRegistry.ScoreCommitment memory s = reg.getScore(7);
        assertEq(s.score, 77);
        assertEq(s.confidence, 62);
        assertEq(s.riskFlags, 1 << 6);
        assertEq(s.modelVersion, 1);
        assertEq(s.computedAt, c.computedAt);
        assertEq(s.committedAt, block.timestamp);
        assertEq(s.evidenceRoot, c.evidenceRoot);
        assertEq(reg.getScore(8).computedAt, 0); // never scored
    }

    // ---- SC-TSR-4 ScoreOutOfRange / UnknownModel
    function test_commit_rejectsOutOfRange() public {
        vm.startPrank(scorer);
        vm.expectRevert(TrustScoreRegistry.ScoreOutOfRange.selector);
        reg.commitScore(1, _c(101, 0, uint64(block.timestamp)));
        vm.expectRevert(TrustScoreRegistry.ScoreOutOfRange.selector);
        reg.commitScore(1, _c(0, 101, uint64(block.timestamp)));
        reg.commitScore(1, _c(100, 100, uint64(block.timestamp))); // bounds inclusive
        vm.stopPrank();
    }

    function test_commit_rejectsUnknownModel() public {
        TrustScoreRegistry.ScoreCommitment memory c = _c(50, 10, uint64(block.timestamp));
        c.modelVersion = 2;
        vm.expectRevert(abi.encodeWithSelector(TrustScoreRegistry.UnknownModel.selector, uint16(2)));
        vm.prank(scorer);
        reg.commitScore(1, c);
    }

    // ---- SC-TSR-5 StaleCommitment: replay, out-of-order, equal, zero
    function test_commit_staleAndReplayRejected() public {
        uint64 t1 = uint64(block.timestamp - 100);
        uint64 t2 = uint64(block.timestamp - 50);
        vm.startPrank(scorer);
        reg.commitScore(1, _c(80, 70, t2));
        vm.expectRevert(abi.encodeWithSelector(TrustScoreRegistry.StaleCommitment.selector, t2, t2));
        reg.commitScore(1, _c(80, 70, t2)); // exact replay
        vm.expectRevert(abi.encodeWithSelector(TrustScoreRegistry.StaleCommitment.selector, t2, t1));
        reg.commitScore(1, _c(95, 90, t1)); // an older, better score arriving late
        vm.expectRevert(abi.encodeWithSelector(TrustScoreRegistry.StaleCommitment.selector, uint64(0), uint64(0)));
        reg.commitScore(2, _c(50, 0, 0)); // computedAt must be > 0
        reg.commitScore(1, _c(60, 70, t2 + 1)); // strictly newer is fine, even if lower
        vm.stopPrank();
        assertEq(reg.getScore(1).score, 60);
    }

    // ---- SC-TSR-6 FutureCommitment (+60 s skew allowed)
    function test_commit_futureBound() public {
        vm.startPrank(scorer);
        vm.expectRevert(TrustScoreRegistry.FutureCommitment.selector);
        reg.commitScore(1, _c(50, 10, uint64(block.timestamp + 61)));
        reg.commitScore(1, _c(50, 10, uint64(block.timestamp + 60)));
        vm.stopPrank();
        assertTrue(reg.isFresh(1, 0)); // ahead of the chain clock: age 0
    }

    // ---- SC-TSR-7 batches: 50 ok, 51 BatchTooLarge, LengthMismatch, atomic
    function _batch(uint256 n, uint64 at)
        internal
        pure
        returns (uint256[] memory ids, TrustScoreRegistry.ScoreCommitment[] memory cs)
    {
        ids = new uint256[](n);
        cs = new TrustScoreRegistry.ScoreCommitment[](n);
        for (uint256 i = 0; i < n; ++i) {
            ids[i] = i + 1;
            cs[i] = _c(uint8(i), uint8(i), at);
        }
    }

    function test_commitScores_batchLimits() public {
        (uint256[] memory ids, TrustScoreRegistry.ScoreCommitment[] memory cs) = _batch(50, uint64(block.timestamp));
        vm.prank(scorer);
        reg.commitScores(ids, cs);
        assertEq(reg.getScore(50).score, 49);
        (ids, cs) = _batch(51, uint64(block.timestamp + 1));
        vm.expectRevert(TrustScoreRegistry.BatchTooLarge.selector);
        vm.prank(scorer);
        reg.commitScores(ids, cs);
        uint256[] memory two = new uint256[](2);
        vm.expectRevert(TrustScoreRegistry.LengthMismatch.selector);
        vm.prank(scorer);
        reg.commitScores(two, cs);
    }

    function test_commitScores_atomic_oneBadEntryRevertsAll() public {
        (uint256[] memory ids, TrustScoreRegistry.ScoreCommitment[] memory cs) = _batch(3, uint64(block.timestamp));
        cs[2].score = 200;
        vm.expectRevert(TrustScoreRegistry.ScoreOutOfRange.selector);
        vm.prank(scorer);
        reg.commitScores(ids, cs);
        assertEq(reg.getScore(1).computedAt, 0);
        // the same agent twice in one batch needs strictly increasing computedAt
        ids[1] = 1;
        cs[2].score = 1;
        vm.expectRevert(
            abi.encodeWithSelector(
                TrustScoreRegistry.StaleCommitment.selector, uint64(block.timestamp), uint64(block.timestamp)
            )
        );
        vm.prank(scorer);
        reg.commitScores(ids, cs);
    }

    function test_commitScores_emptyIsNoop() public {
        vm.prank(scorer);
        reg.commitScores(new uint256[](0), new TrustScoreRegistry.ScoreCommitment[](0));
    }

    // ---- SC-TSR-8 isFresh
    function test_isFresh() public {
        assertFalse(reg.isFresh(1, type(uint32).max)); // never scored
        vm.prank(scorer);
        reg.commitScore(1, _c(50, 10, uint64(block.timestamp - 100)));
        assertTrue(reg.isFresh(1, 100));
        assertFalse(reg.isFresh(1, 99));
        vm.warp(block.timestamp + 1 days);
        assertFalse(reg.isFresh(1, 86_400));
        assertTrue(reg.isFresh(1, 86_400 + 100));
    }

    function testFuzz_commit_storesAnyValidScore(uint256 agentId, uint8 score, uint8 conf, uint32 flags, uint64 skew)
        public
    {
        score = uint8(bound(score, 0, 100));
        conf = uint8(bound(conf, 0, 100));
        uint64 at = uint64(bound(skew, 1, block.timestamp + 60));
        TrustScoreRegistry.ScoreCommitment memory c = _c(score, conf, at);
        c.riskFlags = flags;
        vm.prank(scorer);
        reg.commitScore(agentId, c);
        assertEq(reg.getScore(agentId).riskFlags, flags);
        assertEq(reg.getScore(agentId).computedAt, at);
    }
}

/// Random scorer writes (in order, replays, out of order, batches) and time passing. Ghost: the last accepted computedAt.
contract TsrHandler is Test {
    TrustScoreRegistry internal reg;
    address internal scorer;
    mapping(uint256 => uint64) public lastAccepted;
    uint256 public accepted;
    uint256 public rejected;

    constructor(TrustScoreRegistry r, address s) {
        reg = r;
        scorer = s;
    }

    function commit(uint256 agent, uint64 at, uint8 score) external {
        agent = bound(agent, 1, 5);
        at = uint64(bound(at, 0, block.timestamp + 120));
        TrustScoreRegistry.ScoreCommitment memory c = TrustScoreRegistry.ScoreCommitment({
            score: uint8(bound(score, 0, 100)),
            confidence: 1,
            riskFlags: 0,
            modelVersion: 1,
            computedAt: at,
            committedAt: 0,
            evidenceRoot: bytes32(0)
        });
        uint64 before = reg.getScore(agent).computedAt;
        vm.prank(scorer);
        try reg.commitScore(agent, c) {
            require(at > before, "accepted a non-increasing computedAt");
            lastAccepted[agent] = at;
            accepted++;
        } catch {
            rejected++;
        }
    }

    function replayOld(uint256 agent) external {
        agent = bound(agent, 1, 5);
        uint64 last = reg.getScore(agent).computedAt;
        TrustScoreRegistry.ScoreCommitment memory c = TrustScoreRegistry.ScoreCommitment({
            score: 100,
            confidence: 100,
            riskFlags: 0,
            modelVersion: 1,
            computedAt: last,
            committedAt: 0,
            evidenceRoot: bytes32(0)
        });
        vm.prank(scorer);
        try reg.commitScore(agent, c) {
            revert("a replay was accepted");
        } catch {
            rejected++;
        }
    }

    function warp(uint32 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 3 days));
    }
}

contract TrustScoreRegistryInvariant is StdInvariant, Test {
    TrustScoreRegistry internal reg;
    TsrHandler internal h;

    function setUp() public {
        vm.warp(1_800_000_000);
        reg = new TrustScoreRegistry();
        reg.registerModel(1, keccak256("v1"));
        h = new TsrHandler(reg, makeAddr("scorer"));
        reg.grantRole(reg.SCORER_ROLE(), makeAddr("scorer"));
        targetContract(address(h));
    }

    /// computedAt per agent only moves forward: the stored value is always the last accepted one
    function invariant_computedAtStrictlyIncreasesPerAgent() public view {
        for (uint256 a = 1; a <= 5; ++a) {
            assertEq(reg.getScore(a).computedAt, h.lastAccepted(a));
        }
    }

    function invariant_scoresInRange() public view {
        for (uint256 a = 1; a <= 5; ++a) {
            assertLe(reg.getScore(a).score, 100);
            assertLe(reg.getScore(a).confidence, 100);
        }
    }
}
