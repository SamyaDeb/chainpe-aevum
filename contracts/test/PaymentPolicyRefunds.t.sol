// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {AgentPaymentEscrow} from "../src/AgentPaymentEscrow.sol";
import {ChainPePayment} from "../src/ChainPePayment.sol";
import {ChainPeTypes} from "../src/ChainPeTypes.sol";
import "../src/ChainPeErrors.sol" as E;
import {PaymentPolicy} from "../src/PaymentPolicy.sol";
import {PolicyFixture} from "./utils/PolicyFixture.sol";

/// refunds of vault payments (claimRefund, SC-POL-35…39) and consumer actions signed by the paying session key
/// (confirmEscrow, disputeEscrow, confirmDirect, SC-POL-40…42), on the real ChainPePayment and AgentPaymentEscrow.
contract PaymentPolicyRefundsTest is PolicyFixture {
    bytes32 internal constant EV = keccak256("evidence");
    bytes32 internal constant REASON = keccak256("reason");
    string internal constant REASON_URI = "ipfs://reason";

    function _payE(bytes32 nonce) internal returns (bytes32) {
        return _pay(_pIntentE(nonce));
    }

    function _submit(bytes32 pid) internal {
        vm.prank(payTo);
        esc.submitCompletion(pid, EV, "ipfs://evidence", bytes32(0));
    }

    function _disputeSig(bytes32 pid, uint256 d) internal view returns (bytes memory) {
        return _action(sessionPk, sessionKey, pid, 2, _disputeData(REASON, REASON_URI), d);
    }

    function _disputeViaVault(bytes32 pid) internal {
        uint256 d = _deadline();
        bytes memory s = _disputeSig(pid, d);
        pol.disputeEscrow(pid, REASON, REASON_URI, d, s);
    }

    function _claim(bytes32 pid, uint256 expected) internal {
        uint256 before = pol.balanceOf(owner);
        vm.prank(stranger); // permissionless
        uint256 credited = pol.claimRefund(pid);
        assertEq(credited, expected);
        assertEq(pol.balanceOf(owner), before + expected);
    }

    // ================================================================ SC-POL-35 … 39 claimRefund

    function test_SCPOL35_claimRefund_afterRefundExpired() public {
        bytes32 pid = _payE("a");
        vm.warp(block.timestamp + 601);
        esc.refundExpired(pid);
        assertEq(pol.balanceOf(owner), DEPOSIT - PRICE); // not credited until claimed
        assertEq(token.balanceOf(address(pol)), DEPOSIT); // but the tokens are back
        vm.expectEmit(address(pol));
        emit PaymentPolicy.RefundCredited(pid, owner, PRICE, PRICE);
        _claim(pid, PRICE);
        (,,,, uint128 cred) = pol.spends(pid);
        assertEq(cred, PRICE);
        assertEq(pol.balanceOf(owner), DEPOSIT);
    }

    function test_SCPOL36_claimRefund_afterCancelByProvider() public {
        bytes32 pid = _payE("a");
        _submit(pid);
        vm.prank(payTo);
        esc.cancelByProvider(pid);
        _claim(pid, PRICE);
    }

    function _ruled(bytes32 nonce, uint16 bps) internal returns (bytes32 pid) {
        pid = _payE(nonce);
        _submit(pid);
        _disputeViaVault(pid);
        vm.prank(arbiter);
        esc.resolveDispute(pid, bps, keccak256("ruling"));
    }

    function test_SCPOL37_claimRefund_disputeRulings() public {
        bytes32 p0 = _ruled("0", 0);
        vm.expectRevert(PaymentPolicy.NothingToClaim.selector);
        pol.claimRefund(p0);
        _claim(_ruled("1", 1), PRICE * 1 / 10_000);
        _claim(_ruled("5000", 5000), PRICE / 2);
        _claim(_ruled("10000", 10_000), PRICE);
        // timeout: 50/50
        bytes32 pt = _payE("t");
        _submit(pt);
        _disputeViaVault(pt);
        vm.warp(block.timestamp + 7 days + 1);
        esc.resolveDisputeTimeout(pt);
        _claim(pt, PRICE / 2);
    }

    function test_SCPOL38_claimRefund_directRefundIncremental() public {
        bytes32 pid = _pay(_pIntent("d"));
        token.mint(payTo, PRICE);
        vm.startPrank(payTo);
        token.approve(address(pay), PRICE);
        pay.refund(pid, 20_000);
        vm.stopPrank();
        vm.expectEmit(address(pol));
        emit PaymentPolicy.RefundCredited(pid, owner, 20_000, 20_000);
        _claim(pid, 20_000);
        vm.expectRevert(PaymentPolicy.NothingToClaim.selector);
        pol.claimRefund(pid);
        vm.prank(payTo);
        pay.refund(pid, PRICE - 20_000);
        vm.expectEmit(address(pol));
        emit PaymentPolicy.RefundCredited(pid, owner, PRICE - 20_000, PRICE);
        _claim(pid, PRICE - 20_000);
        assertEq(pol.balanceOf(owner), DEPOSIT);
        assertEq(token.balanceOf(address(pol)), DEPOSIT);
    }

    function test_SCPOL39_claimRefund_onceUnknownExitRules() public {
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.UnknownSpend.selector, bytes32(uint256(7))));
        pol.claimRefund(bytes32(uint256(7)));
        bytes32 pid = _payE("a");
        vm.expectRevert(PaymentPolicy.NothingToClaim.selector); // nothing refunded yet
        pol.claimRefund(pid);
        vm.warp(block.timestamp + 601);
        esc.refundExpired(pid);
        // paused + frozen + revoked: still claimable
        pol.pause();
        vm.startPrank(owner);
        pol.freeze();
        pol.revokeSession(sessionKey);
        vm.stopPrank();
        _claim(pid, PRICE);
        vm.expectRevert(PaymentPolicy.NothingToClaim.selector);
        pol.claimRefund(pid);
        // refunds do not restore the caps
        assertEq(pol.getSession(sessionKey).spentTotal, PRICE);
        assertEq(pol.dailySpent(sessionKey, (block.timestamp - 601) / 1 days), PRICE);
    }

    // ================================================================ SC-POL-40 confirmEscrow

    function test_SCPOL40_confirmEscrow_releases() public {
        bytes32 pid = _payE("a");
        _submit(pid);
        uint256 d = _deadline();
        bytes memory s = _action(sessionPk, sessionKey, pid, 1, bytes32(0), d);
        uint256 before = token.balanceOf(payTo);
        vm.expectEmit(address(pol));
        emit PaymentPolicy.ConsumerActionRelayed(pid, sessionKey, 1);
        vm.prank(relayer);
        pol.confirmEscrow(pid, d, s);
        assertEq(uint8(esc.getEscrow(pid).status), uint8(AgentPaymentEscrow.Status.RELEASED));
        assertEq(token.balanceOf(payTo), before + PRICE);
        // replay: the escrow refuses a second confirmation
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.RELEASED)));
        pol.confirmEscrow(pid, d, s);
    }

    function test_SCPOL40_confirmEscrow_signatureAndSpendChecks() public {
        bytes32 pid = _payE("a");
        _submit(pid);
        uint256 d = _deadline();
        // another session key of the same owner
        address key2 = vm.addr(0xBEEF);
        _createSession(key2, _cfg());
        bytes[] memory bad = new bytes[](4);
        bad[0] = _action(0xBAD, sessionKey, pid, 1, bytes32(0), d);
        bad[1] = _action(0xBEEF, key2, pid, 1, bytes32(0), d);
        bad[2] = _action(sessionPk, sessionKey, pid, 3, bytes32(0), d); // another action
        bad[3] = _action(sessionPk, sessionKey, pid, 1, bytes32(0), d + 1); // another deadline
        for (uint256 k = 0; k < bad.length; ++k) {
            vm.expectRevert(PaymentPolicy.BadSessionSignature.selector);
            pol.confirmEscrow(pid, d, bad[k]);
        }
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.UnknownSpend.selector, bytes32(uint256(1))));
        pol.confirmEscrow(bytes32(uint256(1)), d, bad[0]);
        bytes memory late = _action(sessionPk, sessionKey, pid, 1, bytes32(0), block.timestamp - 1);
        vm.expectRevert(PaymentPolicy.AuthDeadlinePassed.selector);
        pol.confirmEscrow(pid, block.timestamp - 1, late);
        // a DIRECT spend cannot be confirmed as an escrow
        bytes32 direct = _pay(_pIntent("d"));
        vm.expectRevert(PaymentPolicy.InvalidTarget.selector);
        pol.confirmEscrow(direct, d, bad[0]);
    }

    function test_SCPOL40_confirmEscrow_needsLiveSession() public {
        bytes32 pid = _payE("a");
        _submit(pid);
        uint256 d = _deadline();
        bytes memory s = _action(sessionPk, sessionKey, pid, 1, bytes32(0), d);
        vm.prank(owner);
        pol.freeze();
        vm.expectRevert(PaymentPolicy.OwnerFrozen.selector);
        pol.confirmEscrow(pid, d, s);
        vm.prank(owner);
        pol.unfreeze();
        pol.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pol.confirmEscrow(pid, d, s);
        pol.unpause();
        // expired
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.expiry = uint64(block.timestamp + 10);
        _update(c);
        vm.warp(block.timestamp + 11);
        bytes memory s2 = _action(sessionPk, sessionKey, pid, 1, bytes32(0), _deadline());
        uint256 d2 = _deadline();
        vm.expectRevert(PaymentPolicy.SessionExpired.selector);
        pol.confirmEscrow(pid, d2, s2);
    }

    function test_SCPOL40_confirmEscrow_revokedIsInactive() public {
        bytes32 pid = _payE("a");
        _submit(pid);
        uint256 d = _deadline();
        bytes memory s = _action(sessionPk, sessionKey, pid, 1, bytes32(0), d);
        vm.prank(owner);
        pol.revokeSession(sessionKey);
        vm.expectRevert(PaymentPolicy.SessionInactive.selector);
        pol.confirmEscrow(pid, d, s);
        // the owner can still act directly through the agent identity
        vm.prank(owner);
        esc.confirmCompletion(pid);
        assertEq(uint8(esc.getEscrow(pid).status), uint8(AgentPaymentEscrow.Status.RELEASED));
    }

    // ================================================================ SC-POL-41 disputeEscrow

    function test_SCPOL41_disputeEscrow_opensDispute() public {
        bytes32 pid = _payE("a");
        _submit(pid);
        uint256 d = _deadline();
        bytes memory s = _disputeSig(pid, d);
        vm.expectEmit(address(pol));
        emit PaymentPolicy.ConsumerActionRelayed(pid, sessionKey, 2);
        pol.disputeEscrow(pid, REASON, REASON_URI, d, s);
        assertEq(uint8(esc.getEscrow(pid).status), uint8(AgentPaymentEscrow.Status.DISPUTED));
    }

    function test_SCPOL41_disputeEscrow_reasonBound() public {
        bytes32 pid = _payE("a");
        _submit(pid);
        uint256 d = _deadline();
        bytes memory s = _disputeSig(pid, d);
        vm.expectRevert(PaymentPolicy.BadSessionSignature.selector);
        pol.disputeEscrow(pid, REASON, "ipfs://other", d, s);
        vm.expectRevert(PaymentPolicy.BadSessionSignature.selector);
        pol.disputeEscrow(pid, keccak256("other"), REASON_URI, d, s);
        vm.expectRevert(PaymentPolicy.AuthDeadlinePassed.selector);
        pol.disputeEscrow(pid, REASON, REASON_URI, block.timestamp - 1, s);
        bytes32 direct = _pay(_pIntent("d"));
        vm.expectRevert(PaymentPolicy.InvalidTarget.selector);
        pol.disputeEscrow(direct, REASON, REASON_URI, d, s);
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.UnknownSpend.selector, bytes32(uint256(9))));
        pol.disputeEscrow(bytes32(uint256(9)), REASON, REASON_URI, d, s);
    }

    function test_SCPOL41_disputeEscrow_worksRevokedFrozenPausedExpired() public {
        bytes32 pid = _payE("a");
        _submit(pid);
        pol.pause();
        vm.startPrank(owner);
        pol.freeze();
        pol.revokeSession(sessionKey);
        vm.stopPrank();
        _disputeViaVault(pid);
        assertEq(uint8(esc.getEscrow(pid).status), uint8(AgentPaymentEscrow.Status.DISPUTED));
        // and after expiry
        pol.unpause();
        vm.prank(owner);
        pol.unfreeze();
        address key = vm.addr(0xE1);
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.expiry = uint64(block.timestamp + 60);
        _createSession(key, c);
        ChainPeTypes.PaymentIntent memory i = _pIntentE("b");
        uint256 d = _deadline();
        bytes32 pb = pol.pay(i, key, d, _spendSig(0xE1, key, i, d), "");
        _submit(pb);
        vm.warp(block.timestamp + 61);
        d = _deadline();
        bytes memory s = _action(0xE1, key, pb, 2, _disputeData(REASON, REASON_URI), d);
        pol.disputeEscrow(pb, REASON, REASON_URI, d, s);
        assertEq(uint8(esc.getEscrow(pb).status), uint8(AgentPaymentEscrow.Status.DISPUTED));
    }

    // ================================================================ SC-POL-42 confirmDirect

    function test_SCPOL42_confirmDirect() public {
        bytes32 pid = _pay(_pIntent("d"));
        uint256 d = _deadline();
        bytes32 sat = bytes32(uint256(uint8(ChainPePayment.Outcome.SATISFIED)));
        bytes memory s = _action(sessionPk, sessionKey, pid, 3, sat, d);
        // the outcome is bound
        vm.expectRevert(PaymentPolicy.BadSessionSignature.selector);
        pol.confirmDirect(pid, ChainPePayment.Outcome.UNSATISFIED, d, s);
        vm.expectEmit(address(pol));
        emit PaymentPolicy.ConsumerActionRelayed(pid, sessionKey, 3);
        vm.expectEmit(address(pay));
        emit ChainPePayment.ServiceConfirmed(pid, providerAgent, address(pol), ChainPePayment.Outcome.SATISFIED);
        pol.confirmDirect(pid, ChainPePayment.Outcome.SATISFIED, d, s);
        assertEq(uint8(pay.getReceipt(pid).consumerOutcome), uint8(ChainPePayment.Outcome.SATISFIED));
        vm.expectRevert(E.AlreadyConfirmed.selector);
        pol.confirmDirect(pid, ChainPePayment.Outcome.SATISFIED, d, s);
        // an ESCROW spend is not a direct payment
        bytes32 e = _payE("e");
        vm.expectRevert(PaymentPolicy.InvalidTarget.selector);
        pol.confirmDirect(e, ChainPePayment.Outcome.SATISFIED, d, s);
    }

    function test_SCPOL42_confirmDirect_blockedRevokedFrozenPaused() public {
        bytes32 pid = _pay(_pIntent("d"));
        uint256 d = _deadline();
        bytes memory s = _action(sessionPk, sessionKey, pid, 3, bytes32(uint256(1)), d);
        pol.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pol.confirmDirect(pid, ChainPePayment.Outcome.SATISFIED, d, s);
        pol.unpause();
        vm.prank(owner);
        pol.freeze();
        vm.expectRevert(PaymentPolicy.OwnerFrozen.selector);
        pol.confirmDirect(pid, ChainPePayment.Outcome.SATISFIED, d, s);
        vm.prank(owner);
        pol.unfreeze();
        vm.prank(owner);
        pol.revokeSession(sessionKey);
        vm.expectRevert(PaymentPolicy.SessionInactive.selector);
        pol.confirmDirect(pid, ChainPePayment.Outcome.SATISFIED, d, s);
    }
}
