// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {ChainPePayment} from "../src/ChainPePayment.sol";
import {ChainPeTypes} from "../src/ChainPeTypes.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {MockFiatToken} from "./mocks/MockFiatToken.sol";
import {TokenSigs} from "./utils/TokenSigs.sol";
import {PaymentFixture} from "./utils/PaymentFixture.sol";

/// Random actors: payers settling by signature or allowance (including replays and request reuse), providers refunding
/// and recording delivery, consumers confirming, time passing.
contract PaymentHandler is TokenSigs {
    ChainPePayment internal pay;
    MockFiatToken internal token;
    ServiceRegistry internal sr;
    bytes32 internal serviceId;
    uint256 internal payerAgent;
    uint256 internal providerAgent;
    address internal payTo;
    uint256[3] internal pks = [uint256(0xA11CE), 0xB0B, 0xCA7];

    bytes32[] public paymentIds;
    bytes32[] public requestIds;
    mapping(bytes32 => uint256) public paymentsPerRequest; // ghost for I-5, by requestKey(payer, payerAgentId, requestId)
    uint256 public settled;
    uint256 public refunds;

    constructor(ChainPePayment p, MockFiatToken t, ServiceRegistry s, bytes32 sid, uint256 pa, uint256 pv, address pt) {
        pay = p;
        token = t;
        sr = s;
        serviceId = sid;
        payerAgent = pa;
        providerAgent = pv;
        payTo = pt;
    }

    function payerKey(uint256 k) external view returns (uint256) {
        return pks[k];
    }

    function _intent(uint256 seed, bool reuseRequest) internal view returns (ChainPeTypes.PaymentIntent memory i) {
        address payer = vm.addr(pks[seed % 3]);
        bytes32 rid = reuseRequest && requestIds.length > 0
            ? requestIds[seed % requestIds.length]
            : keccak256(abi.encode("rid", seed, payer));
        i = ChainPeTypes.PaymentIntent({
            requestId: rid,
            payerAgentId: payerAgent,
            payeeAgentId: providerAgent,
            serviceId: serviceId,
            payer: payer,
            payTo: payTo,
            amount: sr.getService(serviceId).price,
            mode: ChainPeTypes.Mode.DIRECT,
            validAfter: uint64(block.timestamp - 1),
            validBefore: uint64(block.timestamp + 600),
            salt: keccak256(abi.encode("salt", seed))
        });
    }

    function _record(bytes32 pid, ChainPeTypes.PaymentIntent memory i) internal {
        paymentIds.push(pid);
        requestIds.push(i.requestId);
        paymentsPerRequest[ChainPeTypes.requestKey(i.payer, i.payerAgentId, i.requestId)] += 1;
        settled += 1;
    }

    function settleWithAuthorization(uint256 seed, bool reuseRequest) external {
        ChainPeTypes.PaymentIntent memory i = _intent(seed, reuseRequest);
        bytes32 pid = pay.hashIntent(i);
        bytes memory s =
            _signReceive(token, pks[seed % 3], Auth(i.payer, address(pay), i.amount, i.validAfter, i.validBefore, pid));
        try pay.settleWithAuthorization(i, s) returns (bytes32 got) {
            _record(got, i);
        } catch {}
    }

    function settleWithAllowance(uint256 seed, bool reuseRequest) external {
        ChainPeTypes.PaymentIntent memory i = _intent(seed, reuseRequest);
        vm.startPrank(i.payer);
        token.approve(address(pay), i.amount);
        try pay.settleWithAllowance(i) returns (bytes32 got) {
            _record(got, i);
        } catch {}
        vm.stopPrank();
    }

    function refund(uint256 idx, uint256 amount) external {
        if (paymentIds.length == 0) return;
        bytes32 pid = paymentIds[idx % paymentIds.length];
        ChainPePayment.Receipt memory r = pay.getReceipt(pid);
        amount = bound(amount, 1, r.amount);
        vm.startPrank(payTo);
        token.approve(address(pay), amount);
        try pay.refund(pid, amount) {
            refunds += 1;
        } catch {}
        vm.stopPrank();
    }

    function recordDelivery(uint256 idx) external {
        if (paymentIds.length == 0) return;
        vm.prank(payTo);
        try pay.recordDelivery(paymentIds[idx % paymentIds.length], keccak256(abi.encode(idx)), "") {} catch {}
    }

    function confirm(uint256 idx, bool satisfied) external {
        if (paymentIds.length == 0) return;
        bytes32 pid = paymentIds[idx % paymentIds.length];
        vm.prank(pay.getReceipt(pid).payer);
        try pay.confirmService(pid, satisfied ? ChainPePayment.Outcome.SATISFIED : ChainPePayment.Outcome.UNSATISFIED) {}
        catch {}
    }

    function changePrice(uint256 price) external {
        // providers re-price; old-price intents then fail PriceMismatch (never a partial transfer)
        ServiceRegistry.Service memory s = sr.getService(serviceId);
        ServiceRegistry.ServiceInput memory input = ServiceRegistry.ServiceInput({
            name: s.name,
            price: bound(price, 1, 5_000_000),
            category: s.category,
            modes: s.modes,
            requiredValidator: s.requiredValidator,
            minValidationScore: s.minValidationScore,
            completionWindow: s.completionWindow,
            reviewWindow: s.reviewWindow,
            endpoint: s.endpoint,
            metadataURI: s.metadataURI,
            metadataHash: s.metadataHash
        });
        vm.prank(sr.identityRegistry().ownerOf(providerAgent));
        sr.updateService(serviceId, input);
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 1 days));
    }

    function paymentCount() external view returns (uint256) {
        return paymentIds.length;
    }
}

/// Invariants I-1 and I-5 for ChainPePayment.
contract ChainPePaymentInvariantTest is StdInvariant, PaymentFixture {
    PaymentHandler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new PaymentHandler(pay, token, sr, serviceId, payerAgent, providerAgent, payTo);
        for (uint256 k = 0; k < 3; ++k) {
            token.mint(vm.addr(handler.payerKey(k)), 1_000_000_000);
            id.setOperator(payerAgent, vm.addr(handler.payerKey(k)), true); // each payer may name payerAgent
        }
        targetContract(address(handler));
    }

    /// I-1: direct mode never holds funds, after every transaction.
    function invariant_I1_PaymentContractHoldsNoTokens() public view {
        assertEq(token.balanceOf(address(pay)), 0);
    }

    /// I-5: a (payer, payerAgentId, requestId) maps to at most one paymentId; a paymentId is settled at most once.
    function invariant_I5_OnePaymentPerRequest() public view {
        uint256 n = handler.paymentCount();
        for (uint256 k = 0; k < n; ++k) {
            bytes32 pid = handler.paymentIds(k);
            bytes32 rid = handler.requestIds(k);
            ChainPePayment.Receipt memory r = pay.getReceipt(pid);
            assertEq(handler.paymentsPerRequest(ChainPeTypes.requestKey(r.payer, r.payerAgentId, rid)), 1);
            assertEq(pay.paymentOf(r.payer, r.payerAgentId, rid), pid);
            assertEq(r.requestId, rid);
            assertLe(r.refunded, r.amount);
        }
    }

    /// The handler must really move money in every run (not only reverting calls).
    function afterInvariant() public view {
        assertGt(handler.settled(), 0, "no payment settled in this run");
    }

    /// Accounting: payer, provider and contract balances only move by settled minus refunded amounts.
    function invariant_RefundsNeverExceedPayments() public view {
        uint256 n = handler.paymentCount();
        uint256 paid;
        uint256 refunded;
        for (uint256 k = 0; k < n; ++k) {
            ChainPePayment.Receipt memory r = pay.getReceipt(handler.paymentIds(k));
            paid += r.amount;
            refunded += r.refunded;
        }
        assertEq(token.balanceOf(payTo), paid - refunded);
    }
}
