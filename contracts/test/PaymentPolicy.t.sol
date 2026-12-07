// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AgentPaymentEscrow} from "../src/AgentPaymentEscrow.sol";
import {ChainPeAccessControl} from "../src/ChainPeAccessControl.sol";
import {ChainPePayment} from "../src/ChainPePayment.sol";
import {ChainPeTypes} from "../src/ChainPeTypes.sol";
import "../src/ChainPeErrors.sol" as E;
import {PaymentPolicy} from "../src/PaymentPolicy.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {TrustScoreRegistry} from "../src/TrustScoreRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IValidationRegistry} from "../src/interfaces/IValidationRegistry.sol";
import {MockERC1271Wallet} from "./mocks/MockERC1271Wallet.sol";
import {MockFiatToken, MockHookToken} from "./mocks/MockFiatToken.sol";
import {PolicyFixture} from "./utils/PolicyFixture.sol";

/// PaymentPolicy unit and fuzz tests, SC-POL-1…34 and 43…45.
/// Refunds and consumer actions (SC-POL-35…42): PaymentPolicyRefunds.t.sol. Invariants (SC-POL-46): PaymentPolicyInvariant.t.sol.
contract PaymentPolicyTest is PolicyFixture {
    // ================================================================ SC-POL-1 createSession

    function test_SCPOL01_createSession_storesAndEmits() public {
        address key = makeAddr("key2");
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.escrowOnly = true;
        vm.expectEmit(address(pol));
        emit PaymentPolicy.SessionCreated(owner, key, payerAgent, c);
        _createSession(key, c);
        PaymentPolicy.Session memory s = pol.getSession(key);
        assertEq(s.owner, owner);
        assertTrue(s.active);
        assertEq(s.spentTotal, 0);
        assertEq(s.cfg.agentId, payerAgent);
        assertEq(s.cfg.maxPerTx, c.maxPerTx);
        assertTrue(s.cfg.escrowOnly);
        (address o,, uint128 spent, bool active) = pol.sessions(key);
        assertEq(o, owner);
        assertEq(spent, 0);
        assertTrue(active);
    }

    function test_SCPOL01_createSession_requiresAgentOperator() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.NotAgentOperator.selector, payerAgent));
        pol.createSession(makeAddr("k"), _cfg());
        // an approved operator of the agent may create sessions for it
        id.setOperator(payerAgent, stranger, true);
        vm.prank(stranger);
        pol.createSession(makeAddr("k"), _cfg());
        assertEq(pol.getSession(makeAddr("k")).owner, stranger);
    }

    function test_SCPOL01_createSession_existsZeroKeyAndPause() public {
        vm.prank(owner);
        vm.expectRevert(PaymentPolicy.SessionExists.selector);
        pol.createSession(sessionKey, _cfg());
        vm.prank(owner);
        pol.revokeSession(sessionKey);
        vm.prank(owner);
        vm.expectRevert(PaymentPolicy.SessionExists.selector); // a revoked key stays used
        pol.createSession(sessionKey, _cfg());
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.InvalidSessionConfig.selector, bytes32("sessionKey")));
        pol.createSession(address(0), _cfg());
        pol.pause();
        vm.prank(owner);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pol.createSession(makeAddr("k"), _cfg());
    }

    // ================================================================ SC-POL-2 config validation

    function _expectInvalid(PaymentPolicy.SessionConfig memory c, bytes32 field) internal {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.InvalidSessionConfig.selector, field));
        pol.createSession(makeAddr("bad"), c);
    }

    function test_SCPOL02_configValidation_limitsAndTime() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.maxPerTx = 0;
        _expectInvalid(c, "maxPerTx");
        c = _cfg();
        c.dailyCap = 0;
        _expectInvalid(c, "dailyCap");
        c = _cfg();
        c.totalCap = c.maxPerTx - 1;
        _expectInvalid(c, "totalCap");
        c = _cfg();
        c.expiry = uint64(block.timestamp);
        _expectInvalid(c, "expiry");
        c.expiry = uint64(block.timestamp + 365 days + 1);
        _expectInvalid(c, "expiry");
        c.expiry = uint64(block.timestamp + 365 days); // the bound is inclusive
        vm.prank(owner);
        pol.createSession(makeAddr("year"), c);
        c = _cfg();
        c.validAfter = c.expiry;
        _expectInvalid(c, "validAfter");
    }

    function test_SCPOL02_configValidation_scoreRanges() public {
        PaymentPolicy.SessionConfig memory c = _standard();
        c.minTrustScore = 101;
        _expectInvalid(c, "minTrustScore");
        c = _standard();
        c.minConfidence = 101;
        _expectInvalid(c, "minConfidence");
        c = _standard();
        c.fullTrustScore = 101;
        _expectInvalid(c, "fullTrustScore");
        c = _standard();
        c.approvalBelowScore = 101;
        _expectInvalid(c, "approvalBelowScore");
        c = _standard();
        c.approvalBelowConfidence = 101;
        _expectInvalid(c, "approvalBelowConfidence");
    }

    function test_SCPOL02_configValidation_gateOnAndOff() public {
        PaymentPolicy.SessionConfig memory c = _standard();
        c.maxScoreAge = 0;
        _expectInvalid(c, "maxScoreAge");
        c = _standard();
        c.fullTrustScore = c.minTrustScore - 1;
        _expectInvalid(c, "fullTrustScore");
        c = _standard();
        c.reducedMaxPerTx = c.maxPerTx + 1;
        _expectInvalid(c, "reducedMaxPerTx");
        // gate off: fields that only act with the gate on must be zero
        c = _cfg();
        c.minConfidence = 1;
        _expectInvalid(c, "minConfidence");
        c = _cfg();
        c.blockedRiskFlags = 1;
        _expectInvalid(c, "blockedRiskFlags");
        c = _cfg();
        c.fullTrustScore = 1;
        _expectInvalid(c, "fullTrustScore");
        c = _cfg();
        c.reducedMaxPerTx = 1;
        _expectInvalid(c, "reducedMaxPerTx");
        // gate off with approval bands is valid
        c = _cfg();
        c.approvalBelowScore = 60;
        c.approvalBelowConfidence = 40;
        vm.prank(owner);
        pol.createSession(makeAddr("bands"), c);
    }

    // ================================================================ SC-POL-3 updateSession

    function test_SCPOL03_updateSession_keepsSpendAndApplies() public {
        _pay(_pIntent("a"));
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.maxPerTx = uint128(PRICE - 1);
        c.totalCap = 4_000_000;
        vm.expectEmit(address(pol));
        emit PaymentPolicy.SessionUpdated(owner, sessionKey, c);
        _update(c);
        assertEq(pol.getSession(sessionKey).spentTotal, PRICE);
        assertEq(pol.dailySpent(sessionKey, block.timestamp / 1 days), PRICE);
        assertEq(pol.totalRemaining(sessionKey), 4_000_000 - PRICE);
        _expectPayRevert(_pIntent("b"), abi.encodeWithSelector(PaymentPolicy.OverPerTxCap.selector));
        // not pausable: an owner can tighten limits during an incident
        pol.pause();
        _update(_cfg());
    }

    function test_SCPOL03_updateSession_reverts() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.agentId = providerAgent;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.InvalidSessionConfig.selector, bytes32("agentId")));
        pol.updateSession(sessionKey, c);
        vm.prank(stranger);
        vm.expectRevert(PaymentPolicy.NotSessionOwner.selector);
        pol.updateSession(sessionKey, _cfg());
        vm.prank(owner);
        vm.expectRevert(PaymentPolicy.SessionNotFound.selector);
        pol.updateSession(makeAddr("none"), _cfg());
        c = _cfg();
        c.dailyCap = 0;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.InvalidSessionConfig.selector, bytes32("dailyCap")));
        pol.updateSession(sessionKey, c);
        // the owner lost operator rights on the agent: no more updates
        id.transfer(payerAgent, stranger);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.NotAgentOperator.selector, payerAgent));
        pol.updateSession(sessionKey, _cfg());
    }

    function test_SCPOL03_updateSession_revokedIsInactive() public {
        vm.prank(owner);
        pol.revokeSession(sessionKey);
        vm.prank(owner);
        vm.expectRevert(PaymentPolicy.SessionInactive.selector);
        pol.updateSession(sessionKey, _cfg());
    }

    // ================================================================ SC-POL-4 revokeSession

    function test_SCPOL04_revoke_instantPermanentUnpausable() public {
        pol.pause();
        vm.prank(owner);
        pol.freeze();
        vm.prank(stranger);
        vm.expectRevert(PaymentPolicy.NotSessionOwner.selector);
        pol.revokeSession(sessionKey);
        vm.prank(owner);
        vm.expectRevert(PaymentPolicy.SessionNotFound.selector);
        pol.revokeSession(makeAddr("none"));
        vm.expectEmit(address(pol));
        emit PaymentPolicy.SessionRevoked(owner, sessionKey);
        vm.prank(owner);
        pol.revokeSession(sessionKey);
        pol.unpause();
        vm.prank(owner);
        pol.unfreeze();
        assertFalse(pol.getSession(sessionKey).active);
        _expectPayRevert(_pIntent("a"), abi.encodeWithSelector(PaymentPolicy.SessionInactive.selector));
    }

    // ================================================================ SC-POL-5 allowlist administration

    function test_SCPOL05_allowlists_setUnsetBatchOwner() public {
        uint256[] memory ids = new uint256[](2);
        ids[0] = providerAgent;
        ids[1] = 77;
        vm.expectEmit(address(pol));
        emit PaymentPolicy.RecipientsSet(sessionKey, ids, true);
        vm.prank(owner);
        pol.setRecipients(sessionKey, ids, true);
        assertTrue(pol.recipientAllowed(sessionKey, providerAgent));
        assertTrue(pol.recipientAllowed(sessionKey, 77));
        vm.prank(owner);
        pol.setRecipients(sessionKey, ids, false);
        assertFalse(pol.recipientAllowed(sessionKey, 77));

        bytes32[] memory cats = new bytes32[](1);
        cats[0] = keccak256("research");
        vm.expectEmit(address(pol));
        emit PaymentPolicy.CategoriesSet(sessionKey, cats, true);
        vm.prank(owner);
        pol.setCategories(sessionKey, cats, true);
        assertTrue(pol.categoryAllowed(sessionKey, cats[0]));
        vm.prank(owner);
        pol.setCategories(sessionKey, cats, false);
        assertFalse(pol.categoryAllowed(sessionKey, cats[0]));

        vm.prank(stranger);
        vm.expectRevert(PaymentPolicy.NotSessionOwner.selector);
        pol.setRecipients(sessionKey, ids, true);
        vm.prank(stranger);
        vm.expectRevert(PaymentPolicy.NotSessionOwner.selector);
        pol.setCategories(sessionKey, cats, true);

        uint256[] memory fifty = new uint256[](50);
        bytes32[] memory fiftyC = new bytes32[](50);
        vm.startPrank(owner);
        pol.setRecipients(sessionKey, fifty, true);
        pol.setCategories(sessionKey, fiftyC, true);
        vm.expectRevert(PaymentPolicy.BatchTooLarge.selector);
        pol.setRecipients(sessionKey, new uint256[](51), true);
        vm.expectRevert(PaymentPolicy.BatchTooLarge.selector);
        pol.setCategories(sessionKey, new bytes32[](51), true);
        vm.stopPrank();
    }

    // ================================================================ SC-POL-6 / 7 / 8 funding and exits

    function test_SCPOL06_deposit() public {
        address o2 = makeAddr("owner2");
        token.mint(o2, 300);
        vm.startPrank(o2);
        token.approve(address(pol), 300);
        vm.expectEmit(address(pol));
        emit PaymentPolicy.Deposited(o2, o2, 300);
        pol.deposit(300);
        vm.expectRevert(E.ZeroAmount.selector);
        pol.deposit(0);
        vm.expectRevert(); // no allowance left (token revert)
        pol.deposit(1);
        vm.stopPrank();
        assertEq(pol.balanceOf(o2), 300);
        assertEq(token.balanceOf(address(pol)), DEPOSIT + 300);
        pol.pause();
        vm.prank(o2);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pol.deposit(1);
    }

    function _depositAuth(uint256 pk, uint256 value, bytes32 nonce, address to) internal view returns (bytes memory) {
        Auth memory a = Auth(vm.addr(pk), to, value, block.timestamp - 1, block.timestamp + 600, nonce);
        return _signReceive(token, pk, a);
    }

    function test_SCPOL07_depositWithAuthorization() public {
        uint256 pk = 0xD0D0;
        address from = vm.addr(pk);
        token.mint(from, 1_000);
        bytes memory sig = _depositAuth(pk, 700, "n1", address(pol));
        uint256 va = block.timestamp - 1;
        uint256 vb = block.timestamp + 600;
        vm.expectEmit(address(pol));
        emit PaymentPolicy.Deposited(from, relayer, 700);
        vm.prank(relayer);
        pol.depositWithAuthorization(from, 700, va, vb, "n1", sig);
        assertEq(pol.balanceOf(from), 700);
        assertEq(pol.balanceOf(relayer), 0);
        // nonce single-use
        vm.prank(relayer);
        vm.expectRevert();
        pol.depositWithAuthorization(from, 700, va, vb, "n1", sig);
        // a signature for another amount or receiver does not verify
        bytes memory other = _depositAuth(pk, 200, "n2", address(pol));
        vm.prank(relayer);
        vm.expectRevert();
        pol.depositWithAuthorization(from, 300, va, vb, "n2", other);
        bytes memory toPay = _depositAuth(pk, 200, "n3", address(pay));
        vm.prank(relayer);
        vm.expectRevert();
        pol.depositWithAuthorization(from, 200, va, vb, "n3", toPay);
        vm.expectRevert(E.ZeroAmount.selector);
        pol.depositWithAuthorization(from, 0, va, vb, "n4", other);
        pol.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pol.depositWithAuthorization(from, 200, va, vb, "n2", other);
    }

    function test_SCPOL08_withdraw_alwaysAvailable() public {
        _pay(_pIntent("a"));
        uint256 bal = pol.balanceOf(owner);
        assertEq(bal, DEPOSIT - PRICE);
        vm.prank(owner);
        vm.expectRevert(PaymentPolicy.InsufficientBalance.selector);
        pol.withdraw(bal + 1);
        vm.prank(owner);
        vm.expectRevert(E.ZeroAmount.selector);
        pol.withdraw(0);
        vm.prank(stranger);
        vm.expectRevert(PaymentPolicy.InsufficientBalance.selector);
        pol.withdraw(1);
        // paused + frozen + revoked + expired: the owner still withdraws
        pol.pause();
        vm.startPrank(owner);
        pol.freeze();
        pol.revokeSession(sessionKey);
        vm.warp(block.timestamp + 30 days);
        uint256 before = token.balanceOf(owner);
        vm.expectEmit(address(pol));
        emit PaymentPolicy.Withdrawn(owner, 1_000);
        pol.withdraw(1_000);
        pol.withdraw(bal - 1_000);
        vm.stopPrank();
        assertEq(token.balanceOf(owner), before + bal);
        assertEq(pol.balanceOf(owner), 0);
        assertEq(token.balanceOf(address(pol)), 0);
    }

    // ================================================================ SC-POL-9 / 10 successful payments

    function test_SCPOL09_pay_direct() public {
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        bytes32 ih = pay.hashIntent(i);
        uint256 payToBefore = token.balanceOf(payTo);
        vm.expectEmit(address(pay));
        emit ChainPePayment.PaymentSettled(
            ih, i.requestId, i.serviceId, payerAgent, providerAgent, address(pol), payTo, PRICE, address(pol)
        );
        vm.expectEmit(address(pol));
        emit PaymentPolicy.PolicySpend(owner, sessionKey, ih, address(pay), providerAgent, PRICE, false);
        bytes32 pid = _pay(i);
        assertEq(pid, ih);
        assertEq(token.balanceOf(payTo), payToBefore + PRICE);
        assertEq(token.balanceOf(address(pol)), DEPOSIT - PRICE);
        assertEq(token.balanceOf(address(pay)), 0);
        assertEq(pol.balanceOf(owner), DEPOSIT - PRICE);
        assertTrue(pol.intentUsed(ih));
        (address o, address k, address t, uint128 amt, uint128 cred) = pol.spends(ih);
        assertEq(o, owner);
        assertEq(k, sessionKey);
        assertEq(t, address(pay));
        assertEq(amt, PRICE);
        assertEq(cred, 0);
        assertEq(pol.getSession(sessionKey).spentTotal, PRICE);
        assertEq(pol.dailySpent(sessionKey, block.timestamp / 1 days), PRICE);
        assertEq(pol.dailyRemaining(sessionKey), 2_000_000 - PRICE);
        assertEq(pol.totalRemaining(sessionKey), 5_000_000 - PRICE);
        assertEq(token.allowance(address(pol), address(pay)), 0);
        assertEq(pay.getReceipt(pid).payer, address(pol));
    }

    function test_SCPOL10_pay_escrow() public {
        ChainPeTypes.PaymentIntent memory i = _pIntentE("a");
        bytes32 ih = esc.hashIntent(i);
        vm.expectEmit(address(pol));
        emit PaymentPolicy.PolicySpend(owner, sessionKey, ih, address(esc), providerAgent, PRICE, false);
        bytes32 pid = _pay(i);
        assertEq(pid, ih);
        assertEq(token.balanceOf(address(esc)), PRICE);
        assertEq(uint8(esc.getEscrow(pid).status), uint8(AgentPaymentEscrow.Status.FUNDED));
        assertEq(esc.getEscrow(pid).payer, address(pol));
        assertEq(token.allowance(address(pol), address(esc)), 0);
        (,, address t,,) = pol.spends(ih);
        assertEq(t, address(esc));
    }

    // ================================================================ SC-POL-11 … 20 the B.3 order

    function test_SCPOL11_unknownSession() public {
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        (bool ok, bytes4 reason) = pol.previewPay(i, makeAddr("none"));
        assertFalse(ok);
        assertEq(reason, PaymentPolicy.SessionNotFound.selector);
        uint256 d = _deadline();
        vm.expectRevert(PaymentPolicy.SessionNotFound.selector);
        pol.pay(i, makeAddr("none"), d, "", "");
    }

    function test_SCPOL12_freeze() public {
        vm.expectEmit(address(pol));
        emit PaymentPolicy.Frozen(owner, true);
        vm.prank(owner);
        pol.freeze();
        assertTrue(pol.frozen(owner));
        // frozen is checked before validity: revoke would fail later
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        i.payer = stranger;
        _expectPayRevert(i, abi.encodeWithSelector(PaymentPolicy.OwnerFrozen.selector));
        // freeze is per owner
        assertFalse(pol.frozen(stranger));
        vm.expectEmit(address(pol));
        emit PaymentPolicy.Frozen(owner, false);
        vm.prank(owner);
        pol.unfreeze();
        _pay(_pIntent("a"));
    }

    function test_SCPOL13_sessionValidityBoundaries() public {
        address key = vm.addr(0xBEEF);
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.validAfter = uint64(block.timestamp + 100);
        c.expiry = uint64(block.timestamp + 1000);
        _createSession(key, c);
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        (bool ok, bytes4 r) = pol.previewPay(i, key);
        assertFalse(ok);
        assertEq(r, PaymentPolicy.SessionNotYetValid.selector);
        vm.warp(block.timestamp + 99);
        i = _pIntent("a");
        (, r) = pol.previewPay(i, key);
        assertEq(r, PaymentPolicy.SessionNotYetValid.selector);
        vm.warp(block.timestamp + 1); // = validAfter: valid
        i = _pIntent("b");
        _payWith(0xBEEF, key, i);
        vm.warp(c.expiry); // = expiry: still valid
        i = _pIntent("c");
        _payWith(0xBEEF, key, i);
        vm.warp(c.expiry + 1);
        i = _pIntent("d");
        uint256 d = _deadline();
        bytes memory s = _spendSig(0xBEEF, key, i, d);
        (, r) = pol.previewPay(i, key);
        assertEq(r, PaymentPolicy.SessionExpired.selector);
        vm.expectRevert(PaymentPolicy.SessionExpired.selector);
        pol.pay(i, key, d, s, "");
    }

    function _payWith(uint256 pk, address key, ChainPeTypes.PaymentIntent memory i) internal returns (bytes32) {
        uint256 d = _deadline();
        bytes memory s = _spendSig(pk, key, i, d);
        return pol.pay(i, key, d, s, "");
    }

    function test_SCPOL14_spendDeadline() public {
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        uint256 d = block.timestamp; // = now: ok
        bytes memory s = _spendSig(sessionPk, sessionKey, i, d);
        pol.pay(i, sessionKey, d, s, "");
        i = _pIntent("b");
        d = block.timestamp - 1;
        s = _spendSig(sessionPk, sessionKey, i, d);
        i.payer = stranger; // later check also fails: the deadline comes first
        vm.expectRevert(PaymentPolicy.AuthDeadlinePassed.selector);
        pol.pay(i, sessionKey, d, s, "");
    }

    function test_SCPOL15_payerNotPolicy() public {
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        i.payer = payer;
        i.payerAgentId = 999; // AgentMismatch would come later
        _expectPayRevert(i, abi.encodeWithSelector(PaymentPolicy.PayerNotPolicy.selector));
    }

    function test_SCPOL16_agentMismatch() public {
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        i.payerAgentId = providerAgent;
        _expectPayRevert(i, abi.encodeWithSelector(PaymentPolicy.AgentMismatch.selector, payerAgent, providerAgent));
    }

    function test_SCPOL17_escrowOnly() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.escrowOnly = true;
        _update(c);
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        i.validBefore = uint64(block.timestamp); // IntentExpired would come later
        _expectPayRevert(i, abi.encodeWithSelector(PaymentPolicy.EscrowRequired.selector));
        _pay(_pIntentE("b"));
    }

    function test_SCPOL18_intentWindow() public {
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        i.validAfter = uint64(block.timestamp);
        _expectPayRevert(i, abi.encodeWithSelector(E.IntentNotYetValid.selector, uint64(block.timestamp)));
        i = _pIntent("a");
        i.validBefore = uint64(block.timestamp);
        _expectPayRevert(i, abi.encodeWithSelector(E.IntentExpired.selector, uint64(block.timestamp)));
    }

    function test_SCPOL19_intentAlreadyUsed() public {
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        _pay(i);
        _expectPayRevert(i, abi.encodeWithSelector(PaymentPolicy.IntentAlreadyUsed.selector));
        // the same fields in ESCROW mode are another intent (other target domain), but the requestId is reused there too:
        // escrow has its own request map, so it settles
        ChainPeTypes.PaymentIntent memory e = i;
        e.mode = ChainPeTypes.Mode.ESCROW;
        assertTrue(esc.hashIntent(e) != pay.hashIntent(i));
        _pay(e);
    }

    function test_SCPOL20_badSessionSignature() public {
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        uint256 d = _deadline();
        bytes32 ih = pay.hashIntent(i);
        bytes[] memory bad = new bytes[](6);
        bad[0] = _spendSig(0xBAD, sessionKey, i, d); // another signer
        bad[1] = _sign(sessionPk, pol.hashSpend(sessionKey, ih, address(esc), d)); // another target
        bad[2] = _sign(sessionPk, pol.hashSpend(sessionKey, ih, address(pay), d + 1)); // another deadline
        bad[3] = _sign(sessionPk, pol.hashSpend(sessionKey, keccak256("other"), address(pay), d)); // another intent
        bad[4] = hex"1234"; // garbage
        bad[5] = _sign(sessionPk, pol.hashOwnerApproval(sessionKey, sessionKey, ih, d)); // another type
        for (uint256 k = 0; k < bad.length; ++k) {
            vm.expectRevert(PaymentPolicy.BadSessionSignature.selector);
            pol.pay(i, sessionKey, d, bad[k], "");
        }
        // a signature is checked before the limits: an over-cap intent with a bad signature reports the signature
        i = _pIntentFor(big, ChainPeTypes.Mode.DIRECT, "big");
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.maxPerTx = uint128(PRICE);
        _update(c);
        vm.expectRevert(PaymentPolicy.BadSessionSignature.selector);
        pol.pay(i, sessionKey, d, bad[0], "");
    }

    function test_SCPOL20_erc1271SessionKey() public {
        uint256 innerPk = 0xC0DE;
        MockERC1271Wallet w = new MockERC1271Wallet(vm.addr(innerPk));
        address key = address(w);
        _createSession(key, _cfg());
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        uint256 d = _deadline();
        bytes memory good = _sign(innerPk, pol.hashSpend(key, pay.hashIntent(i), address(pay), d));
        bytes memory bad = _sign(0xBAD, pol.hashSpend(key, pay.hashIntent(i), address(pay), d));
        vm.expectRevert(PaymentPolicy.BadSessionSignature.selector);
        pol.pay(i, key, d, bad, "");
        pol.pay(i, key, d, good, "");
        assertEq(pol.getSession(key).spentTotal, PRICE);
    }

    // ================================================================ SC-POL-21 … 26 limits and allowlists

    function test_SCPOL21_perTxCap() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.maxPerTx = uint128(PRICE);
        _update(c);
        _pay(_pIntent("eq"));
        c.maxPerTx = uint128(PRICE - 1);
        _update(c);
        _expectPayRevert(_pIntent("gt"), abi.encodeWithSelector(PaymentPolicy.OverPerTxCap.selector));
    }

    function test_SCPOL22_dailyCap_resetsAtUtcMidnight() public {
        // start at 23:50 UTC
        vm.warp((block.timestamp / 1 days + 1) * 1 days - 600);
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.dailyCap = uint128(2 * BIG_PRICE + PRICE); // 0.85
        c.expiry = uint64(block.timestamp + 7 days);
        _update(c);
        _pay(_pIntentFor(big, ChainPeTypes.Mode.DIRECT, "1"));
        _pay(_pIntentFor(big, ChainPeTypes.Mode.DIRECT, "2"));
        assertEq(pol.dailyRemaining(sessionKey), PRICE);
        _pay(_pIntent("3")); // exactly the cap
        assertEq(pol.dailyRemaining(sessionKey), 0);
        _expectPayRevert(_pIntent("4"), abi.encodeWithSelector(PaymentPolicy.OverDailyCap.selector));
        vm.warp((block.timestamp / 1 days + 1) * 1 days); // 00:00 UTC
        assertEq(pol.dailyRemaining(sessionKey), c.dailyCap);
        _pay(_pIntent("4"));
    }

    function test_SCPOL23_totalCap() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.maxPerTx = uint128(BIG_PRICE);
        c.totalCap = uint128(2 * BIG_PRICE);
        _update(c);
        _pay(_pIntentFor(big, ChainPeTypes.Mode.DIRECT, "1"));
        vm.warp(block.timestamp + 1 days);
        _pay(_pIntentFor(big, ChainPeTypes.Mode.DIRECT, "2"));
        assertEq(pol.totalRemaining(sessionKey), 0);
        vm.warp(block.timestamp + 1 days);
        _expectPayRevert(_pIntent("3"), abi.encodeWithSelector(PaymentPolicy.OverTotalCap.selector));
        assertEq(pol.totalRemaining(makeAddr("none")), 0);
        assertEq(pol.dailyRemaining(makeAddr("none")), 0);
    }

    function test_SCPOL24_insufficientBalance() public {
        vm.prank(owner);
        pol.withdraw(DEPOSIT - PRICE + 1);
        // another owner's money in the vault is not usable
        _deposit(stranger, 10_000_000);
        _expectPayRevert(_pIntent("a"), abi.encodeWithSelector(PaymentPolicy.InsufficientBalance.selector));
        _deposit(owner, 1);
        _pay(_pIntent("a"));
        assertEq(pol.balanceOf(owner), 0);
        assertEq(pol.balanceOf(stranger), 10_000_000);
    }

    function test_SCPOL25_recipientAllowlist() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.recipientAllowlistOnly = true;
        _update(c);
        _expectPayRevert(
            _pIntent("a"), abi.encodeWithSelector(PaymentPolicy.RecipientNotAllowed.selector, providerAgent)
        );
        uint256[] memory ids = new uint256[](1);
        ids[0] = providerAgent;
        vm.prank(owner);
        pol.setRecipients(sessionKey, ids, true);
        _pay(_pIntent("a"));
    }

    function test_SCPOL26_categoryAllowlist() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.categoryAllowlistOnly = true;
        _update(c);
        bytes32 cat = keccak256("research");
        _expectPayRevert(_pIntent("a"), abi.encodeWithSelector(PaymentPolicy.CategoryNotAllowed.selector, cat));
        bytes32[] memory cats = new bytes32[](1);
        cats[0] = keccak256("weather");
        vm.prank(owner);
        pol.setCategories(sessionKey, cats, true);
        _expectPayRevert(_pIntent("a"), abi.encodeWithSelector(PaymentPolicy.CategoryNotAllowed.selector, cat));
        cats[0] = cat;
        vm.prank(owner);
        pol.setCategories(sessionKey, cats, true);
        _pay(_pIntent("a"));
    }

    // ================================================================ SC-POL-27 … 29 trust gate

    function _gate() internal returns (PaymentPolicy.SessionConfig memory c) {
        c = _cfg();
        c.minTrustScore = 40;
        c.fullTrustScore = 40;
        c.minConfidence = 20;
        c.maxScoreAge = 3600;
        c.blockedRiskFlags = 0x5;
        _update(c);
    }

    function test_SCPOL27_trustGate_missingFailsClosed() public {
        _gate();
        _expectPayRevert(
            _pIntentE("a"), abi.encodeWithSelector(PaymentPolicy.TrustScoreMissing.selector, providerAgent)
        );
    }

    function test_SCPOL27_trustGate_lowScoreAndConfidence() public {
        _gate();
        _score(providerAgent, 39, 90, 0, uint64(block.timestamp));
        _expectPayRevert(
            _pIntentE("a"), abi.encodeWithSelector(PaymentPolicy.TrustScoreTooLow.selector, providerAgent, 39, 40)
        );
        vm.warp(block.timestamp + 1);
        _score(providerAgent, 40, 19, 0, uint64(block.timestamp));
        _expectPayRevert(
            _pIntentE("a"), abi.encodeWithSelector(PaymentPolicy.TrustConfidenceTooLow.selector, providerAgent, 19, 20)
        );
        vm.warp(block.timestamp + 1);
        _score(providerAgent, 40, 20, 0, uint64(block.timestamp));
        _pay(_pIntentE("a"));
    }

    function test_SCPOL27_trustGate_freshness() public {
        _gate();
        uint64 t = uint64(block.timestamp);
        _score(providerAgent, 90, 90, 0, t);
        vm.warp(t + 3600); // age = maxScoreAge: fresh
        _pay(_pIntentE("a"));
        vm.warp(t + 3601);
        _expectPayRevert(
            _pIntentE("b"), abi.encodeWithSelector(PaymentPolicy.TrustScoreStale.selector, providerAgent, t)
        );
        // a commitment ahead of the chain clock (scorer skew, <= 60 s) counts as age 0
        _score(providerAgent, 90, 90, 0, uint64(block.timestamp + 60));
        _pay(_pIntentE("b"));
    }

    function test_SCPOL27_trustGate_riskFlags() public {
        _gate();
        _score(providerAgent, 90, 90, 0x6, uint64(block.timestamp)); // 0x6 & 0x5 = 0x4
        _expectPayRevert(
            _pIntentE("a"), abi.encodeWithSelector(PaymentPolicy.RiskFlagBlocked.selector, providerAgent, uint32(0x4))
        );
        vm.warp(block.timestamp + 1);
        _score(providerAgent, 90, 90, 0x2, uint64(block.timestamp)); // not blocked
        _pay(_pIntentE("a"));
    }

    function test_SCPOL27_trustGate_offDoesNotReadRegistry() public {
        // the default session has every trust field 0: a reverting registry must not matter
        vm.mockCallRevert(address(tsr), abi.encodeWithSelector(TrustScoreRegistry.getScore.selector), "boom");
        _pay(_pIntent("a"));
    }

    function test_SCPOL28_reducedTier() public {
        _update(_standard()); // min 40, full 80, reduced 0.5 tUSD8 escrow-only, approval below 60
        _score(providerAgent, 70, 80, 0, uint64(block.timestamp));
        // DIRECT in the reduced tier
        _expectPayRevert(
            _pIntent("a"), abi.encodeWithSelector(PaymentPolicy.ReducedTrustRequiresEscrow.selector, providerAgent, 70)
        );
        // over the reduced cap
        PaymentPolicy.SessionConfig memory c = _standard();
        c.reducedMaxPerTx = uint128(PRICE - 1);
        _update(c);
        _expectPayRevert(
            _pIntentE("a"), abi.encodeWithSelector(PaymentPolicy.OverReducedTrustCap.selector, providerAgent, 70)
        );
        // within the cap, ESCROW: ok without approval (70 >= approvalBelowScore 60, confidence 80 >= 40)
        _update(_standard());
        (bool ok, bytes4 r) = pol.previewPay(_pIntentE("a"), sessionKey);
        assertTrue(ok);
        assertEq(r, bytes4(0));
        _pay(_pIntentE("a"));
        // score >= fullTrustScore: normal limits, DIRECT allowed
        vm.warp(block.timestamp + 1);
        _score(providerAgent, 80, 80, 0, uint64(block.timestamp));
        _pay(_pIntent("b"));
    }

    function test_SCPOL29_trustBasedApproval() public {
        _update(_standard());
        _score(providerAgent, 55, 80, 0, uint64(block.timestamp)); // < approvalBelowScore 60
        ChainPeTypes.PaymentIntent memory i = _pIntentE("a");
        (bool ok, bytes4 r) = pol.previewPay(i, sessionKey);
        assertTrue(ok);
        assertEq(r, PaymentPolicy.OwnerApprovalRequired.selector);
        uint256 d = _deadline();
        bytes memory s = _spendSig(sessionPk, sessionKey, i, d);
        vm.expectRevert(PaymentPolicy.OwnerApprovalRequired.selector);
        pol.pay(i, sessionKey, d, s, "");
        vm.expectEmit(address(pol));
        emit PaymentPolicy.PolicySpend(owner, sessionKey, esc.hashIntent(i), address(esc), providerAgent, PRICE, true);
        _payApproved(i);
        // low confidence alone also asks the owner
        vm.warp(block.timestamp + 1);
        _score(providerAgent, 90, 39, 0, uint64(block.timestamp));
        (, r) = pol.previewPay(_pIntent("b"), sessionKey);
        assertEq(r, PaymentPolicy.OwnerApprovalRequired.selector);
        _payApproved(_pIntent("b"));
    }

    function test_SCPOL29_gateOff_missingScoreAsksOwner() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.approvalBelowConfidence = 40; // only the band; minTrustScore = 0
        _update(c);
        (bool ok, bytes4 r) = pol.previewPay(_pIntent("a"), sessionKey);
        assertTrue(ok);
        assertEq(r, PaymentPolicy.OwnerApprovalRequired.selector);
        _payApproved(_pIntent("a"));
        c = _cfg();
        c.approvalBelowScore = 60;
        _update(c);
        (, r) = pol.previewPay(_pIntent("b"), sessionKey);
        assertEq(r, PaymentPolicy.OwnerApprovalRequired.selector);
        _score(providerAgent, 60, 0, 0, uint64(block.timestamp)); // = band: no approval
        (, r) = pol.previewPay(_pIntent("b"), sessionKey);
        assertEq(r, bytes4(0));
        _pay(_pIntent("b"));
    }

    // ================================================================ SC-POL-30 / 31 approval threshold

    function test_SCPOL30_approvalThreshold_eoa() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.approvalThreshold = uint128(PRICE);
        _update(c);
        _pay(_pIntent("eq")); // amount = threshold: no approval
        ChainPeTypes.PaymentIntent memory i = _pIntentFor(big, ChainPeTypes.Mode.DIRECT, "big");
        uint256 d = _deadline();
        bytes memory s = _spendSig(sessionPk, sessionKey, i, d);
        vm.expectRevert(PaymentPolicy.OwnerApprovalRequired.selector);
        pol.pay(i, sessionKey, d, s, "");
        bytes32 ih = pay.hashIntent(i);
        bytes[] memory bad = new bytes[](4);
        bad[0] = _ownerSig(0xBAD, sessionKey, i, d); // wrong signer
        bad[1] = _sign(payerPk, pol.hashOwnerApproval(owner, sessionKey, keccak256("x"), d)); // another intent
        bad[2] = _sign(payerPk, pol.hashOwnerApproval(owner, sessionKey, ih, d + 1)); // another deadline
        bad[3] = _sign(payerPk, pol.hashOwnerApproval(owner, makeAddr("k"), ih, d)); // another session
        for (uint256 k = 0; k < bad.length; ++k) {
            vm.expectRevert(PaymentPolicy.BadOwnerSignature.selector);
            pol.pay(i, sessionKey, d, s, bad[k]);
        }
        vm.expectEmit(address(pol));
        emit PaymentPolicy.PolicySpend(owner, sessionKey, ih, address(pay), providerAgent, BIG_PRICE, true);
        pol.pay(i, sessionKey, d, s, _ownerSig(payerPk, sessionKey, i, d));
        // NO_APPROVAL: never, and an unneeded owner signature is ignored
        c.approvalThreshold = pol.NO_APPROVAL();
        _update(c);
        i = _pIntentFor(big, ChainPeTypes.Mode.DIRECT, "big2");
        s = _spendSig(sessionPk, sessionKey, i, d);
        vm.expectEmit(address(pol));
        emit PaymentPolicy.PolicySpend(
            owner, sessionKey, pay.hashIntent(i), address(pay), providerAgent, BIG_PRICE, false
        );
        pol.pay(i, sessionKey, d, s, hex"dead");
    }

    function test_SCPOL31_approval_erc1271Owner() public {
        uint256 innerPk = 0x0A0A;
        address wOwner = address(new MockERC1271Wallet(vm.addr(innerPk)));
        address key = vm.addr(0x5E56);
        _walletSession(wOwner, key);
        ChainPeTypes.PaymentIntent memory i = _pIntent("w");
        uint256 d = _deadline();
        bytes32 ih = pay.hashIntent(i);
        bytes memory s = _sign(0x5E56, pol.hashSpend(key, ih, address(pay), d));
        bytes memory bad = _sign(0xBAD, pol.hashOwnerApproval(wOwner, key, ih, d));
        vm.expectRevert(PaymentPolicy.BadOwnerSignature.selector);
        pol.pay(i, key, d, s, bad);
        bytes memory good = _sign(innerPk, pol.hashOwnerApproval(wOwner, key, ih, d));
        pol.pay(i, key, d, s, good);
        assertEq(pol.balanceOf(wOwner), 1_000_000 - PRICE);
    }

    /// A contract-wallet owner (operator of payerAgent) with 1 tUSD8 and a session that needs approval for every payment.
    function _walletSession(address wOwner, address key) internal {
        id.setOperator(payerAgent, wOwner, true);
        token.mint(wOwner, 1_000_000);
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.approvalThreshold = 0;
        vm.startPrank(wOwner);
        token.approve(address(pol), 1_000_000);
        pol.deposit(1_000_000);
        pol.createSession(key, c);
        vm.stopPrank();
    }

    // ================================================================ SC-POL-32 previewPay

    function test_SCPOL32_previewPay_okAndFirstFailure() public {
        (bool ok, bytes4 r) = pol.previewPay(_pIntent("a"), sessionKey);
        assertTrue(ok);
        assertEq(r, bytes4(0));
        // the first failing check wins: frozen + wrong payer + wrong agent -> OwnerFrozen
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        i.payer = stranger;
        i.payerAgentId = 42;
        vm.prank(owner);
        pol.freeze();
        (ok, r) = pol.previewPay(i, sessionKey);
        assertFalse(ok);
        assertEq(r, PaymentPolicy.OwnerFrozen.selector);
        vm.prank(owner);
        pol.unfreeze();
        (, r) = pol.previewPay(i, sessionKey);
        assertEq(r, PaymentPolicy.PayerNotPolicy.selector);
        i.payer = address(pol);
        (, r) = pol.previewPay(i, sessionKey);
        assertEq(r, PaymentPolicy.AgentMismatch.selector);
    }

    /// For random configs and intents, previewPay fails iff pay (with valid signatures) reverts, with the same selector.
    function testFuzz_SCPOL32_previewPayParity(
        uint128 maxPerTx,
        uint8 minScore,
        uint8 score,
        uint8 confidence,
        uint8 approvalBelowScore,
        uint8 flags,
        uint16 seed
    ) public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.maxPerTx = uint128(bound(maxPerTx, 1, 1_000_000));
        c.minTrustScore = uint8(bound(minScore, 0, 100));
        if (c.minTrustScore > 0) {
            c.fullTrustScore = uint8(bound(uint256(c.minTrustScore) + seed % 30, c.minTrustScore, 100));
            c.reducedMaxPerTx = uint128(bound(seed, 0, c.maxPerTx));
            c.maxScoreAge = 600;
            c.blockedRiskFlags = flags & 0x3;
            c.minConfidence = uint8(seed % 50);
        }
        c.approvalBelowScore = uint8(bound(approvalBelowScore, 0, 100));
        c.escrowOnly = seed % 7 == 0;
        c.recipientAllowlistOnly = seed % 11 == 0;
        c.approvalThreshold = seed % 5 == 0 ? 0 : type(uint128).max;
        _update(c);
        if (seed % 3 != 0) {
            _score(
                providerAgent,
                uint8(bound(score, 0, 100)),
                uint8(bound(confidence, 0, 100)),
                flags,
                uint64(block.timestamp)
            );
        }
        if (seed % 13 == 0) vm.warp(block.timestamp + 601);
        bytes32 svc = seed % 2 == 0 ? serviceId : big;
        ChainPeTypes.PaymentIntent memory i = _pIntentFor(
            svc, seed % 4 < 2 ? ChainPeTypes.Mode.DIRECT : ChainPeTypes.Mode.ESCROW, bytes32(uint256(seed))
        );
        if (seed % 17 == 0) i.payerAgentId = 999;
        if (seed % 19 == 0) i.payer = stranger;

        (bool ok, bytes4 reason) = pol.previewPay(i, sessionKey);
        uint256 d = _deadline();
        bytes memory s = _spendSig(sessionPk, sessionKey, i, d);
        bytes memory o = _ownerSig(payerPk, sessionKey, i, d);
        try pol.pay(i, sessionKey, d, s, o) returns (bytes32) {
            assertTrue(ok, "pay ok but preview failed");
        } catch (bytes memory err) {
            assertFalse(ok, "preview ok but pay reverted");
            assertEq(bytes4(err), reason, "selector differs");
        }
    }

    // ================================================================ SC-POL-33 target binding

    function test_SCPOL33_targetBinding() public {
        // a target that returns another paymentId -> InvalidTarget
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        vm.mockCall(
            address(pay),
            abi.encodeWithSelector(ChainPePayment.settleWithAllowance.selector),
            abi.encode(bytes32(uint256(1)))
        );
        uint256 d = _deadline();
        bytes memory s = _spendSig(sessionPk, sessionKey, i, d);
        vm.expectRevert(PaymentPolicy.InvalidTarget.selector);
        pol.pay(i, sessionKey, d, s, "");
        vm.clearMockedCalls();
        // the target's own checks still run
        i.amount = PRICE - 1;
        s = _spendSig(sessionPk, sessionKey, i, d);
        vm.expectRevert(abi.encodeWithSelector(E.PriceMismatch.selector, PRICE, PRICE - 1));
        pol.pay(i, sessionKey, d, s, "");
        i = _pIntent("a");
        _pay(i);
        ChainPeTypes.PaymentIntent memory again = _pIntent("b");
        again.requestId = i.requestId; // new salt, same request
        s = _spendSig(sessionPk, sessionKey, again, d);
        vm.expectRevert(abi.encodeWithSelector(
                E.RequestAlreadyPaid.selector, address(pol), i.payerAgentId, i.requestId, pay.hashIntent(i)
            ));
        pol.pay(again, sessionKey, d, s, "");
        assertEq(token.allowance(address(pol), address(pay)), 0);
    }

    // ================================================================ SC-POL-34 pause

    function test_SCPOL34_pauseRules() public {
        bytes32 pidE = _pay(_pIntentE("e"));
        bytes32 pauserRole = pol.PAUSER_ROLE();
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, pauserRole)
        );
        pol.pause();
        pol.pause();
        // blocked
        ChainPeTypes.PaymentIntent memory i = _pIntent("a");
        uint256 d = _deadline();
        bytes memory s = _spendSig(sessionPk, sessionKey, i, d);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pol.pay(i, sessionKey, d, s, "");
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pol.confirmEscrow(pidE, d, "");
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pol.confirmDirect(pidE, ChainPePayment.Outcome.SATISFIED, d, "");
        // not blocked: withdraw, revoke, update, allowlists, freeze (disputeEscrow and claimRefund: refunds suite)
        vm.startPrank(owner);
        pol.withdraw(1);
        pol.updateSession(sessionKey, _cfg());
        pol.setRecipients(sessionKey, new uint256[](1), true);
        pol.setCategories(sessionKey, new bytes32[](1), true);
        pol.freeze();
        pol.unfreeze();
        pol.revokeSession(sessionKey);
        vm.stopPrank();
        pol.unpause();
        assertFalse(pol.paused());
    }

    // ================================================================ SC-POL-43 reentrancy

    function test_SCPOL43_reentrancyViaHookToken() public {
        MockHookToken hook = new MockHookToken();
        _deployStack(hook);
        _deployEscrow();
        _deployPolicy();
        _deposit(owner, DEPOSIT);
        _createSession(sessionKey, _cfg());
        ChainPeTypes.PaymentIntent memory outer = _pIntent("outer");
        ChainPeTypes.PaymentIntent memory inner = _pIntent("inner");
        uint256 d = _deadline();
        bytes memory so = _spendSig(sessionPk, sessionKey, outer, d);
        bytes memory si = _spendSig(sessionPk, sessionKey, inner, d);

        bytes[] memory reentries = new bytes[](4);
        reentries[0] = abi.encodeCall(PaymentPolicy.pay, (inner, sessionKey, d, si, bytes("")));
        reentries[1] = abi.encodeCall(PaymentPolicy.withdraw, (1));
        reentries[2] = abi.encodeCall(PaymentPolicy.deposit, (1));
        reentries[3] = abi.encodeCall(PaymentPolicy.claimRefund, (bytes32(0)));
        for (uint256 k = 0; k < reentries.length; ++k) {
            hook.setHook(address(pol), reentries[k]);
            vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
            pol.pay(outer, sessionKey, d, so, "");
        }
        // withdraw and deposit re-entered into pay
        hook.setHook(address(0), "");
        hook.mint(owner, 1);
        vm.prank(owner);
        hook.approve(address(pol), 1);
        hook.setHook(address(pol), reentries[0]);
        vm.prank(owner);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        pol.withdraw(1);
        vm.prank(owner);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        pol.deposit(1);
        hook.setHook(address(0), "");
        pol.pay(outer, sessionKey, d, so, "");
    }

    // ================================================================ SC-POL-44 admin and wiring

    function test_SCPOL44_constructorWiring() public {
        IERC20 t = IERC20(address(token));
        IIdentityRegistry ir = id.registry();
        vm.expectRevert(PaymentPolicy.ConfigMismatch.selector);
        new PaymentPolicy(IERC20(address(0)), pay, esc, sr, tsr, ir);
        vm.expectRevert(PaymentPolicy.ConfigMismatch.selector);
        new PaymentPolicy(t, pay, esc, sr, TrustScoreRegistry(address(0)), ir);
        IERC20 otherToken = IERC20(address(new MockFiatToken()));
        IIdentityRegistry otherId = IIdentityRegistry(makeAddr("otherId"));
        vm.expectRevert(PaymentPolicy.ConfigMismatch.selector);
        new PaymentPolicy(otherToken, pay, esc, sr, tsr, ir); // the registry's token differs
        vm.expectRevert(PaymentPolicy.ConfigMismatch.selector);
        new PaymentPolicy(t, pay, esc, sr, tsr, otherId);
        ServiceRegistry sr2 = new ServiceRegistry(ir, address(token));
        ChainPePayment pay2 = new ChainPePayment(t, sr2, ir);
        AgentPaymentEscrow esc2 = new AgentPaymentEscrow(t, sr2, ir, IValidationRegistry(address(vr)));
        vm.expectRevert(PaymentPolicy.ConfigMismatch.selector);
        new PaymentPolicy(t, pay2, esc, sr, tsr, ir); // payment on another registry
        vm.expectRevert(PaymentPolicy.ConfigMismatch.selector);
        new PaymentPolicy(t, pay, esc2, sr, tsr, ir); // escrow on another registry
        PaymentPolicy ok = new PaymentPolicy(t, pay, esc, sr, tsr, ir);
        assertEq(address(ok.token()), address(token));
        assertEq(address(ok.payment()), address(pay));
        assertEq(address(ok.escrow()), address(esc));
        assertEq(address(ok.serviceRegistry()), address(sr));
        assertEq(address(ok.trustRegistry()), address(tsr));
        assertEq(address(ok.identityRegistry()), address(ir));
    }

    function test_SCPOL44_adminCannotRenounceAndHasNoFundPower() public {
        bytes32 adminRole = pol.DEFAULT_ADMIN_ROLE();
        vm.expectRevert(ChainPeAccessControl.CannotRenounceAdmin.selector);
        pol.renounceRole(adminRole, address(this));
        // the admin (this test contract) cannot spend or withdraw an owner's balance
        vm.expectRevert(PaymentPolicy.InsufficientBalance.selector);
        pol.withdraw(1);
        assertEq(pol.balanceOf(owner), DEPOSIT);
        assertEq(
            pol.SPEND_TYPEHASH(),
            keccak256("Spend(address sessionKey,bytes32 intentHash,address target,uint256 deadline)")
        );
        assertEq(
            pol.APPROVAL_TYPEHASH(),
            keccak256("OwnerApproval(address owner,address sessionKey,bytes32 intentHash,uint256 deadline)")
        );
        assertEq(
            pol.CONSUMER_ACTION_TYPEHASH(),
            keccak256(
                "ConsumerAction(address sessionKey,bytes32 paymentId,uint8 action,bytes32 dataHash,uint256 deadline)"
            )
        );
        assertEq(pol.MAX_ALLOWLIST_BATCH(), 50);
    }

    // ================================================================ SC-POL-45 fuzz: caps over spend sequences

    function testFuzz_SCPOL45_capsHoldOverSequences(uint128 dailyCap, uint128 totalCap, uint256 price, uint256 seed)
        public
    {
        price = bound(price, 1, 1_000_000);
        bytes32 svc = _publish("fuzz", price, 3);
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.maxPerTx = uint128(price);
        c.dailyCap = uint128(bound(dailyCap, 1, 3_000_000));
        c.totalCap = uint128(bound(totalCap, price, 6_000_000));
        c.expiry = uint64(block.timestamp + 60 days);
        _update(c);
        _deposit(owner, 10_000_000);
        uint256 total;
        for (uint256 k = 0; k < 24; ++k) {
            uint256 r = uint256(keccak256(abi.encode(seed, k)));
            vm.warp(block.timestamp + (r % 5 == 0 ? 1 days : r % 3600));
            ChainPeTypes.PaymentIntent memory i = _pIntentFor(svc, ChainPeTypes.Mode.DIRECT, bytes32(k));
            (bool ok,) = pol.previewPay(i, sessionKey);
            uint256 day = block.timestamp / 1 days;
            bool within = pol.dailySpent(sessionKey, day) + price <= c.dailyCap && total + price <= c.totalCap;
            assertEq(ok, within, "ok iff within caps");
            if (ok) {
                _pay(i);
                total += price;
            }
            assertLe(pol.dailySpent(sessionKey, day), c.dailyCap);
            assertLe(pol.getSession(sessionKey).spentTotal, c.totalCap);
            assertEq(pol.getSession(sessionKey).spentTotal, total);
        }
        assertEq(pol.balanceOf(owner), DEPOSIT + 10_000_000 - total);
    }

    // ================================================================ policy users share payer = the policy

    /// Every policy payment has payer = address(pol); the key also holds payerAgentId (the session's bound agent, which only that
    /// agent's owner/operators can bind), so another policy user cannot burn this agent's requestId.
    function test_T210_OtherPolicyUserCannotBurnRequestId() public {
        (address attacker, uint256 attackerAgent,) = _attackerSetup();
        uint256 aPk = 0xBAD;
        address aKey = vm.addr(aPk);
        _deposit(attacker, 1_000_000);
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.agentId = attackerAgent;
        vm.prank(attacker);
        pol.createSession(aKey, c);
        // the attacker cannot bind a session to the victim's agent
        c.agentId = payerAgent;
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(PaymentPolicy.NotAgentOperator.selector, payerAgent));
        pol.createSession(makeAddr("aKey2"), c);

        ChainPeTypes.PaymentIntent memory v = _pIntent("quoted");
        ChainPeTypes.PaymentIntent memory a = _pIntent("quoted");
        a.payerAgentId = attackerAgent;
        a.salt = keccak256("attacker salt");
        bytes32 apid = _payWith(aPk, aKey, a); // same requestId, same service, through the shared policy
        assertEq(pay.paymentOf(address(pol), attackerAgent, v.requestId), apid);

        bytes32 vpid = _pay(v);
        assertEq(pay.paymentOf(address(pol), payerAgent, v.requestId), vpid);
        assertTrue(apid != vpid);
    }
}
