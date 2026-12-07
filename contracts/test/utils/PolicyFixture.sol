// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ChainPeTypes} from "../../src/ChainPeTypes.sol";
import {PaymentPolicy} from "../../src/PaymentPolicy.sol";
import {TrustScoreRegistry} from "../../src/TrustScoreRegistry.sol";
import {EscrowFixture} from "./EscrowFixture.sol";

/// EscrowFixture + TrustScoreRegistry (model v1, a scorer) + PaymentPolicy, with:
///   owner     = the fixture's `payer` (key payerPk), which owns `payerAgent`; it deposits 5 tUSD8 into the vault
///   session   = key sessionPk, bound to payerAgent, the default config below (trust gate off, no approvals)
///   big       = a 0.4 tUSD8 DIRECT|ESCROW service of the provider (category "research"), for cap tests
abstract contract PolicyFixture is EscrowFixture {
    PaymentPolicy internal pol;
    TrustScoreRegistry internal tsr;
    address internal scorer = makeAddr("scorer");
    address internal owner; // = payer
    uint256 internal sessionPk = 0x5E55;
    address internal sessionKey;
    bytes32 internal big;

    uint256 internal constant BIG_PRICE = 400_000;
    uint256 internal constant DEPOSIT = 5_000_000;
    bytes32 internal constant SPEC_V1 = keccak256("model-v1");

    function setUp() public virtual override {
        super.setUp();
        _deployPolicy();
        big = _publish("big", BIG_PRICE, 3);
        sessionKey = vm.addr(sessionPk);
        owner = payer;
        _deposit(owner, DEPOSIT);
        _createSession(sessionKey, _cfg());
    }

    function _deployPolicy() internal {
        tsr = new TrustScoreRegistry();
        tsr.registerModel(1, SPEC_V1);
        tsr.grantRole(tsr.SCORER_ROLE(), scorer);
        pol = new PaymentPolicy(IERC20(address(token)), pay, esc, sr, tsr, id.registry());
        pay.setPolicyContract(address(pol)); // the trusted payer for payerAgentId bindings (set once)
        esc.setPolicyContract(address(pol));
    }

    /// 1 tUSD8 per tx, 2 per day, 5 in total, 7 days, no approvals, trust gate off, no allowlists.
    function _cfg() internal view returns (PaymentPolicy.SessionConfig memory c) {
        c.agentId = payerAgent;
        c.maxPerTx = 1_000_000;
        c.dailyCap = 2_000_000;
        c.totalCap = 5_000_000;
        c.approvalThreshold = type(uint128).max;
        c.validAfter = 0;
        c.expiry = uint64(block.timestamp + 7 days);
    }

    /// "standard" preset (flags = SYBIL_CLUSTER|COLLUSION_RING|WASH_PATTERN stand-in mask 0x7).
    function _standard() internal view returns (PaymentPolicy.SessionConfig memory c) {
        c = _cfg();
        c.minTrustScore = 40;
        c.fullTrustScore = 80;
        c.reducedMaxPerTx = c.maxPerTx / 2;
        c.approvalBelowScore = 60;
        c.approvalBelowConfidence = 40;
        c.maxScoreAge = 86_400;
        c.blockedRiskFlags = 0x7;
    }

    function _deposit(address who, uint256 amount) internal {
        token.mint(who, amount);
        vm.startPrank(who);
        token.approve(address(pol), amount);
        pol.deposit(amount);
        vm.stopPrank();
    }

    function _createSession(address key, PaymentPolicy.SessionConfig memory c) internal {
        vm.prank(owner);
        pol.createSession(key, c);
    }

    function _update(PaymentPolicy.SessionConfig memory c) internal {
        vm.prank(owner);
        pol.updateSession(sessionKey, c);
    }

    function _score(uint256 agentId, uint8 score, uint8 confidence, uint32 flags, uint64 computedAt) internal {
        vm.prank(scorer);
        tsr.commitScore(
            agentId,
            TrustScoreRegistry.ScoreCommitment({
                score: score,
                confidence: confidence,
                riskFlags: flags,
                modelVersion: 1,
                computedAt: computedAt,
                committedAt: 0,
                evidenceRoot: keccak256("root")
            })
        );
    }

    /// A vault intent (payer = the vault) for `service` in `mode`.
    function _pIntentFor(bytes32 service, ChainPeTypes.Mode mode, bytes32 nonce)
        internal
        view
        returns (ChainPeTypes.PaymentIntent memory i)
    {
        i = ChainPeTypes.PaymentIntent({
            requestId: keccak256(
                abi.encode("chainpe.request.v1", block.chainid, payerAgent, providerAgent, service, address(pol), nonce)
            ),
            payerAgentId: payerAgent,
            payeeAgentId: providerAgent,
            serviceId: service,
            payer: address(pol),
            payTo: payTo,
            amount: sr.getService(service).price,
            mode: mode,
            validAfter: uint64(block.timestamp - 1),
            validBefore: uint64(block.timestamp + 600),
            salt: keccak256(abi.encode("salt", nonce))
        });
    }

    function _pIntent(bytes32 nonce) internal view returns (ChainPeTypes.PaymentIntent memory) {
        return _pIntentFor(serviceId, ChainPeTypes.Mode.DIRECT, nonce);
    }

    function _pIntentE(bytes32 nonce) internal view returns (ChainPeTypes.PaymentIntent memory) {
        return _pIntentFor(serviceId, ChainPeTypes.Mode.ESCROW, nonce);
    }

    function _target(ChainPeTypes.PaymentIntent memory i) internal view returns (address) {
        return i.mode == ChainPeTypes.Mode.ESCROW ? address(esc) : address(pay);
    }

    function _ih(ChainPeTypes.PaymentIntent memory i) internal view returns (bytes32) {
        return i.mode == ChainPeTypes.Mode.ESCROW ? esc.hashIntent(i) : pay.hashIntent(i);
    }

    function _spendSig(uint256 pk, address key, ChainPeTypes.PaymentIntent memory i, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sign(pk, pol.hashSpend(key, _ih(i), _target(i), deadline));
    }

    function _ownerSig(uint256 pk, address key, ChainPeTypes.PaymentIntent memory i, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sign(pk, pol.hashOwnerApproval(owner, key, _ih(i), deadline));
    }

    function _deadline() internal view returns (uint256) {
        return block.timestamp + 300;
    }

    /// pay by the relayer with the session's signature and no owner signature.
    function _pay(ChainPeTypes.PaymentIntent memory i) internal returns (bytes32) {
        uint256 d = _deadline();
        bytes memory s = _spendSig(sessionPk, sessionKey, i, d);
        vm.prank(relayer);
        return pol.pay(i, sessionKey, d, s, "");
    }

    /// pay with the owner's approval as well.
    function _payApproved(ChainPeTypes.PaymentIntent memory i) internal returns (bytes32) {
        uint256 d = _deadline();
        bytes memory s = _spendSig(sessionPk, sessionKey, i, d);
        bytes memory o = _ownerSig(payerPk, sessionKey, i, d);
        vm.prank(relayer);
        return pol.pay(i, sessionKey, d, s, o);
    }

    function _expectPayRevert(ChainPeTypes.PaymentIntent memory i, bytes memory err) internal {
        uint256 d = _deadline();
        bytes memory s = _spendSig(sessionPk, sessionKey, i, d);
        (bool ok, bytes4 reason) = pol.previewPay(i, sessionKey);
        assertFalse(ok, "previewPay ok");
        assertEq(reason, bytes4(err), "previewPay reason");
        vm.prank(relayer);
        vm.expectRevert(err);
        pol.pay(i, sessionKey, d, s, "");
    }

    function _action(uint256 pk, address key, bytes32 pid, uint8 action, bytes32 dataHash, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sign(pk, pol.hashConsumerAction(key, pid, action, dataHash, deadline));
    }

    function _disputeData(bytes32 reasonHash, string memory reasonURI) internal pure returns (bytes32) {
        return keccak256(abi.encode(reasonHash, keccak256(bytes(reasonURI))));
    }
}
