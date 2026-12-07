// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ChainPePayment} from "../src/ChainPePayment.sol";
import {ChainPeAccessControl} from "../src/ChainPeAccessControl.sol";
import {ChainPeTypes} from "../src/ChainPeTypes.sol";
import "../src/ChainPeErrors.sol" as E;
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {MockFiatToken, MockHookToken, MockFalseReturnToken} from "./mocks/MockFiatToken.sol";
import {MockIdentityRegistry} from "./mocks/MockIdentityRegistry.sol";
import {MockPolicyWiring} from "./mocks/MockPolicyWiring.sol";
import {PaymentFixture} from "./utils/PaymentFixture.sol";

/// ChainPePayment.
contract ChainPePaymentTest is PaymentFixture {
    event PaymentSettled(
        bytes32 indexed paymentId,
        bytes32 indexed requestId,
        bytes32 indexed serviceId,
        uint256 payerAgentId,
        uint256 payeeAgentId,
        address payer,
        address payTo,
        uint256 amount,
        address relayer
    );
    event DeliveryRecorded(bytes32 indexed paymentId, uint256 indexed payeeAgentId, bytes32 deliveryHash, string deliveryURI);
    event ServiceConfirmed(
        bytes32 indexed paymentId, uint256 indexed payeeAgentId, address indexed confirmer, ChainPePayment.Outcome outcome
    );
    event PaymentRefunded(bytes32 indexed paymentId, address indexed payer, uint256 amount, uint256 totalRefunded);
    event FeedbackEligible(
        bytes32 indexed requestId,
        uint256 indexed payeeAgentId,
        address indexed client,
        uint256 payerAgentId,
        bytes32 paymentId,
        uint8 evidenceLevel
    );
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);
    event Transfer(address indexed from, address indexed to, uint256 value);

    string internal constant BAD_SIG = "FiatTokenV2: invalid signature";

    // ================================================================ construction, admin, hashing

    function test_Constructor() public view {
        assertEq(address(pay.token()), address(token));
        assertEq(address(pay.serviceRegistry()), address(sr));
        assertEq(address(pay.identityRegistry()), address(id.registry()));
        assertTrue(pay.hasRole(pay.DEFAULT_ADMIN_ROLE(), address(this)));
        assertTrue(pay.hasRole(pay.PAUSER_ROLE(), address(this)));
        assertEq(pay.EVIDENCE_DIRECT_CONFIRMED(), 1);
    }

    function test_Constructor_ConfigMismatch() public {
        IIdentityRegistry reg = id.registry();
        MockFiatToken other = new MockFiatToken();
        vm.expectRevert(ChainPePayment.ConfigMismatch.selector);
        new ChainPePayment(IERC20(address(other)), sr, reg);
        MockIdentityRegistry otherId = new MockIdentityRegistry();
        vm.expectRevert(ChainPePayment.ConfigMismatch.selector);
        new ChainPePayment(IERC20(address(token)), sr, IIdentityRegistry(address(otherId)));
        ServiceRegistry zeroTokenSr = new ServiceRegistry(reg, address(0));
        vm.expectRevert(ChainPePayment.ConfigMismatch.selector);
        new ChainPePayment(IERC20(address(0)), zeroTokenSr, reg);
    }

    function test_AdminRenounceBlocked_PauseGated() public {
        bytes32 adminRole = pay.DEFAULT_ADMIN_ROLE();
        bytes32 pauser = pay.PAUSER_ROLE();
        vm.expectRevert(ChainPeAccessControl.CannotRenounceAdmin.selector);
        pay.renounceRole(adminRole, address(this));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, pauser));
        pay.pause();
        pay.pause();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, pauser));
        pay.unpause();
        pay.unpause();
        assertFalse(pay.paused());
    }

    function test_HashIntent_IsEip712ChainPeV1() public view {
        ChainPeTypes.PaymentIntent memory i = _intent("h");
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("ChainPe"),
                keccak256("1"),
                block.chainid,
                address(pay)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                ChainPeTypes.PAYMENT_INTENT_TYPEHASH,
                i.requestId,
                i.payerAgentId,
                i.payeeAgentId,
                i.serviceId,
                i.payer,
                i.payTo,
                i.amount,
                uint8(i.mode),
                i.validAfter,
                i.validBefore,
                i.salt
            )
        );
        assertEq(pay.hashIntent(i), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        (, string memory name, string memory version, uint256 chainId, address vc,,) = pay.eip712Domain();
        assertEq(name, "ChainPe");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(vc, address(pay));
    }

    // ================================================================ happy paths

    function test_SettleWithAuthorization() public {
        ChainPeTypes.PaymentIntent memory i = _intent("a");
        bytes32 pid = pay.hashIntent(i);
        bytes memory s = _sig(i);
        vm.expectEmit(address(token));
        emit AuthorizationUsed(payer, pid);
        vm.expectEmit(address(token));
        emit Transfer(payer, address(pay), PRICE);
        vm.expectEmit(address(token));
        emit Transfer(address(pay), payTo, PRICE);
        vm.expectEmit(address(pay));
        emit PaymentSettled(pid, i.requestId, serviceId, payerAgent, providerAgent, payer, payTo, PRICE, relayer);
        vm.prank(relayer);
        assertEq(pay.settleWithAuthorization(i, s), pid);

        assertEq(token.balanceOf(payer), 10_000_000 - PRICE);
        assertEq(token.balanceOf(payTo), PRICE);
        assertEq(token.balanceOf(address(pay)), 0, "I-1");
        assertEq(token.balanceOf(relayer), 0, "relayer pays gas only");
        assertTrue(token.authorizationState(payer, pid));
        assertEq(pay.paymentOf(payer, payerAgent, i.requestId), pid);
        _assertReceipt(pid, i, 0, ChainPePayment.ReceiptStatus.SETTLED);
    }

    function test_SettleWithAllowance() public {
        ChainPeTypes.PaymentIntent memory i = _intent("b");
        bytes32 pid = pay.hashIntent(i);
        vm.prank(payer);
        token.approve(address(pay), PRICE); // exact-amount approval (T2)
        vm.expectEmit(address(pay));
        emit PaymentSettled(pid, i.requestId, serviceId, payerAgent, providerAgent, payer, payTo, PRICE, payer);
        vm.prank(payer);
        assertEq(pay.settleWithAllowance(i), pid);
        assertEq(token.balanceOf(payTo), PRICE);
        assertEq(token.balanceOf(address(pay)), 0, "I-1");
        assertEq(token.allowance(payer, address(pay)), 0);
        assertFalse(token.authorizationState(payer, pid), "allowance path uses no EIP-3009 nonce");
        _assertReceipt(pid, i, 0, ChainPePayment.ReceiptStatus.SETTLED);
    }

    function test_Settle_PayerWithoutIdentity() public {
        ChainPeTypes.PaymentIntent memory i = _intent("anon");
        i.payerAgentId = 0; // allowed: lowers trust signals only
        bytes32 pid = _settle(i);
        assertEq(pay.getReceipt(pid).payerAgentId, 0);
    }

    function _assertReceipt(
        bytes32 pid,
        ChainPeTypes.PaymentIntent memory i,
        uint256 refunded,
        ChainPePayment.ReceiptStatus status
    ) internal view {
        ChainPePayment.Receipt memory r = pay.getReceipt(pid);
        assertEq(r.requestId, i.requestId);
        assertEq(r.serviceId, i.serviceId);
        assertEq(r.payerAgentId, i.payerAgentId);
        assertEq(r.payeeAgentId, i.payeeAgentId);
        assertEq(r.payer, i.payer);
        assertEq(r.payTo, i.payTo);
        assertEq(r.amount, i.amount);
        assertEq(r.refunded, refunded);
        assertEq(r.settledAt, T0);
        assertEq(uint8(r.status), uint8(status));
        assertEq(uint8(r.consumerOutcome), 0);
        assertEq(r.deliveryHash, bytes32(0));
        assertEq(pay.payerRefunded(pid), refunded);
    }

    // ================================================================ every error, in order

    function _expectSettleRevert(ChainPeTypes.PaymentIntent memory i, bytes memory err) internal {
        bytes memory s = _sig(i);
        vm.prank(relayer);
        vm.expectRevert(err);
        pay.settleWithAuthorization(i, s);
    }

    /// Start from an intent that violates every check, then fix one fault at a time: each step must revert with the
    /// next error in the documented order (§3 steps 1–5).
    function test_ErrorsInDocumentedOrder() public {
        bytes32 escrowOnly = _publish("escrow-only", PRICE, 2);
        bytes32 inactive = _publish("inactive", PRICE, 3);
        vm.prank(providerOwner);
        sr.setServiceActive(inactive, false);

        ChainPeTypes.PaymentIntent memory i = _intent("order");
        uint64 now_ = uint64(block.timestamp);
        i.mode = ChainPeTypes.Mode.ESCROW;
        i.validAfter = now_; // not yet valid (needs now > validAfter)
        i.validBefore = now_; // expired
        i.amount = 0;
        i.payeeAgentId = 0;
        i.serviceId = inactive;

        _expectSettleRevert(i, abi.encodeWithSelector(E.WrongMode.selector));
        i.mode = ChainPeTypes.Mode.DIRECT;
        _expectSettleRevert(i, abi.encodeWithSelector(E.IntentNotYetValid.selector, now_));
        i.validAfter = now_ - 1;
        _expectSettleRevert(i, abi.encodeWithSelector(E.IntentExpired.selector, now_));
        i.validBefore = now_ - 1 + 7 days + 1; // lifetime 7 days + 1 s
        _expectSettleRevert(i, abi.encodeWithSelector(E.IntentLifetimeTooLong.selector));
        i.validBefore = now_ - 1 + 7 days; // exactly the maximum lifetime is allowed
        _expectSettleRevert(i, abi.encodeWithSelector(E.ZeroAmount.selector));
        i.amount = PRICE + 1;
        _expectSettleRevert(i, abi.encodeWithSelector(E.ZeroPayeeAgent.selector));
        i.payeeAgentId = providerAgent + 1;
        _expectSettleRevert(i, abi.encodeWithSelector(E.ServiceInactive.selector, inactive));
        i.serviceId = escrowOnly;
        _expectSettleRevert(i, abi.encodeWithSelector(E.ServiceModeNotAccepted.selector, escrowOnly, uint8(0)));
        i.serviceId = serviceId;
        _expectSettleRevert(i, abi.encodeWithSelector(E.PayeeAgentMismatch.selector, providerAgent, providerAgent + 1));
        i.payeeAgentId = providerAgent;
        i.payTo = stranger;
        _expectSettleRevert(i, abi.encodeWithSelector(E.PayToMismatch.selector, payTo, stranger));
        i.payTo = payTo;
        _expectSettleRevert(i, abi.encodeWithSelector(E.PriceMismatch.selector, PRICE, PRICE + 1));
        i.amount = PRICE;
        bytes32 pid = _settle(i); // all checks pass
        // step 5: the same intent again
        _expectSettleRevert(i, abi.encodeWithSelector(E.PaymentAlreadyExists.selector, pid));
        // step 5: same requestId, new salt (a different paymentId)
        i.salt = keccak256("new salt");
        _expectSettleRevert(i, abi.encodeWithSelector(E.RequestAlreadyPaid.selector, payer, payerAgent, i.requestId, pid));
    }

    function test_UnknownServiceIsInactive() public {
        ChainPeTypes.PaymentIntent memory i = _intent("u");
        i.serviceId = keccak256("no such service");
        _expectSettleRevert(i, abi.encodeWithSelector(E.ServiceInactive.selector, i.serviceId));
    }

    function test_TimeBoundaries() public {
        uint64 now_ = uint64(block.timestamp);
        ChainPeTypes.PaymentIntent memory i = _intent("t1");
        i.validAfter = now_ - 1;
        i.validBefore = now_ + 1; // validBefore = now + 1: ok
        _settle(i);
        i = _intent("t2");
        i.validBefore = now_; // = now: expired
        _expectSettleRevert(i, abi.encodeWithSelector(E.IntentExpired.selector, now_));
        i.validBefore = now_ - 1; // now - 1: expired
        i.validAfter = now_ - 2;
        _expectSettleRevert(i, abi.encodeWithSelector(E.IntentExpired.selector, now_ - 1));
    }

    function test_Allowance_PayerMismatch_First() public {
        ChainPeTypes.PaymentIntent memory i = _intent("pm");
        i.mode = ChainPeTypes.Mode.ESCROW; // would be WrongMode, but the caller check comes first
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(E.PayerMismatch.selector, payer, relayer));
        pay.settleWithAllowance(i);
    }

    function test_Allowance_TwiceAndRequestReuse() public {
        ChainPeTypes.PaymentIntent memory i = _intent("tw");
        vm.startPrank(payer);
        token.approve(address(pay), 3 * PRICE);
        bytes32 pid = pay.settleWithAllowance(i);
        vm.expectRevert(abi.encodeWithSelector(E.PaymentAlreadyExists.selector, pid));
        pay.settleWithAllowance(i);
        i.salt = bytes32(uint256(7));
        vm.expectRevert(abi.encodeWithSelector(E.RequestAlreadyPaid.selector, payer, payerAgent, i.requestId, pid));
        pay.settleWithAllowance(i);
        vm.stopPrank();
    }

    function test_Allowance_RunsTheSameChecks() public {
        ChainPeTypes.PaymentIntent memory i = _intent("same");
        i.amount = 0;
        vm.prank(payer);
        vm.expectRevert(E.ZeroAmount.selector);
        pay.settleWithAllowance(i);
    }

    // ================================================================ signature binding

    /// Each intent field changed after signing: either a ChainPe check or the token's signature check rejects it.
    function test_EveryModifiedFieldBreaksTheSignature() public {
        ChainPeTypes.PaymentIntent memory orig = _intent("bind");
        bytes memory s = _sig(orig);

        // Fields the contract does not cross-check: the recomputed nonce differs -> the token rejects the signature.
        ChainPeTypes.PaymentIntent memory m;
        m = _copy(orig);
        m.requestId = keccak256("other request");
        _expectTokenReject(m, s);
        m = _copy(orig);
        m.payerAgentId = 0; // a changed field the payer may sign for (another agent id would fail the binding first)
        _expectTokenReject(m, s);
        m = _copy(orig);
        m.salt = keccak256("other salt");
        _expectTokenReject(m, s);
        m = _copy(orig);
        m.validAfter = orig.validAfter - 1;
        _expectTokenReject(m, s);
        m = _copy(orig);
        m.validBefore = orig.validBefore + 1;
        _expectTokenReject(m, s);
        m = _copy(orig);
        address otherPayer = vm.addr(0xB0B);
        token.mint(otherPayer, PRICE);
        m.payer = otherPayer; // the signature is alice's
        // alice's agent is not bob's, so the binding rejects it first; without an agent the token rejects the signature
        _expectRevertWithSig(m, s, abi.encodeWithSelector(E.PayerAgentMismatch.selector, otherPayer, payerAgent));
        m.payerAgentId = 0;
        _expectTokenReject(m, s);

        // serviceId: a second identical service of the same provider passes every check, the signature does not.
        m = _copy(orig);
        m.serviceId = _publish("research-copy", PRICE, 3);
        _expectTokenReject(m, s);

        // Fields the contract cross-checks first.
        m = _copy(orig);
        m.payTo = stranger;
        _expectRevertWithSig(m, s, abi.encodeWithSelector(E.PayToMismatch.selector, payTo, stranger));
        m = _copy(orig);
        m.amount = PRICE * 2;
        _expectRevertWithSig(m, s, abi.encodeWithSelector(E.PriceMismatch.selector, PRICE, PRICE * 2));
        m = _copy(orig);
        m.payeeAgentId = payerAgent;
        _expectRevertWithSig(m, s, abi.encodeWithSelector(E.PayeeAgentMismatch.selector, providerAgent, payerAgent));
        m = _copy(orig);
        m.mode = ChainPeTypes.Mode.ESCROW;
        _expectRevertWithSig(m, s, abi.encodeWithSelector(E.WrongMode.selector));

        // payTo and amount also reach the token when the service really changed: the signature still fails.
        address newWallet = makeAddr("newWallet");
        id.setAgentWallet(providerAgent, newWallet);
        sr.refreshPayTo(serviceId);
        m = _copy(orig);
        m.payTo = newWallet;
        _expectTokenReject(m, s);
        id.setAgentWallet(providerAgent, payTo);
        sr.refreshPayTo(serviceId);

        // the original intent still settles with its signature
        vm.prank(relayer);
        pay.settleWithAuthorization(orig, s);
        assertEq(token.balanceOf(payTo), PRICE);
    }

    function test_SignatureForAnotherVerifyingContractFails() public {
        // e.g. a signature meant for AgentPaymentEscrow (another verifyingContract) used on ChainPePayment
        ChainPePayment other = new ChainPePayment(IERC20(address(token)), sr, id.registry());
        ChainPeTypes.PaymentIntent memory i = _intent("x-domain");
        bytes memory s = _sigFor(i, other, payerPk);
        _expectTokenReject(i, s);
    }

    function test_SignatureByWrongKeyFails() public {
        ChainPeTypes.PaymentIntent memory i = _intent("wrong-key");
        bytes memory s = _sigFor(i, pay, 0xBAD);
        _expectTokenReject(i, s);
    }

    function test_FrontRunnerCannotUseTheSignatureDirectly() public {
        ChainPeTypes.PaymentIntent memory i = _intent("fr");
        bytes memory s = _sig(i);
        bytes32 nonce = pay.hashIntent(i);
        vm.prank(stranger);
        vm.expectRevert("FiatTokenV2: caller must be the payee");
        token.receiveWithAuthorization(i.payer, address(pay), i.amount, i.validAfter, i.validBefore, nonce, s);
    }

    function test_CanceledAuthorizationCannotSettle() public {
        ChainPeTypes.PaymentIntent memory i = _intent("cancel");
        bytes memory s = _sig(i);
        bytes32 nonce = pay.hashIntent(i);
        bytes memory c = _sign(payerPk, _cancelDigest(token, payer, nonce));
        token.cancelAuthorization(payer, nonce, c); // SDK cancelIntent
        vm.prank(relayer);
        vm.expectRevert("FiatTokenV2: authorization is used or canceled");
        pay.settleWithAuthorization(i, s);
    }

    function _copy(ChainPeTypes.PaymentIntent memory i) internal pure returns (ChainPeTypes.PaymentIntent memory c) {
        c = ChainPeTypes.PaymentIntent(
            i.requestId,
            i.payerAgentId,
            i.payeeAgentId,
            i.serviceId,
            i.payer,
            i.payTo,
            i.amount,
            i.mode,
            i.validAfter,
            i.validBefore,
            i.salt
        );
    }

    function _expectTokenReject(ChainPeTypes.PaymentIntent memory i, bytes memory s) internal {
        vm.prank(relayer);
        vm.expectRevert(bytes(BAD_SIG));
        pay.settleWithAuthorization(i, s);
    }

    function _expectRevertWithSig(ChainPeTypes.PaymentIntent memory i, bytes memory s, bytes memory err) internal {
        vm.prank(relayer);
        vm.expectRevert(err);
        pay.settleWithAuthorization(i, s);
    }

    // ================================================================ token failures (T3)

    function test_BlacklistedPayer() public {
        ChainPeTypes.PaymentIntent memory i = _intent("bl1");
        bytes memory s = _sig(i);
        token.blacklist(payer);
        vm.prank(relayer);
        vm.expectRevert("Blacklistable: account is blacklisted");
        pay.settleWithAuthorization(i, s);
        assertEq(uint8(pay.getReceipt(pay.hashIntent(i)).status), 0, "nothing recorded");
        token.unBlacklist(payer);
        vm.prank(relayer);
        pay.settleWithAuthorization(i, s); // the same signature works once the cause is gone
    }

    function test_BlacklistedPayTo() public {
        ChainPeTypes.PaymentIntent memory i = _intent("bl2");
        bytes memory s = _sig(i);
        token.blacklist(payTo);
        vm.prank(relayer);
        vm.expectRevert("Blacklistable: account is blacklisted");
        pay.settleWithAuthorization(i, s);
        assertEq(token.balanceOf(address(pay)), 0);
        assertEq(token.balanceOf(payer), 10_000_000);
    }

    function test_PausedToken() public {
        ChainPeTypes.PaymentIntent memory i = _intent("tp");
        bytes memory s = _sig(i);
        token.pause();
        vm.prank(relayer);
        vm.expectRevert("Pausable: paused");
        pay.settleWithAuthorization(i, s);
    }

    function test_InsufficientBalanceAndAllowance() public {
        ChainPeTypes.PaymentIntent memory i = _intent("ib");
        bytes32 big = _publish("big", 20_000_000, 3);
        i.serviceId = big;
        i.amount = 20_000_000;
        bytes memory s = _sig(i);
        vm.prank(relayer);
        vm.expectRevert("ERC20: transfer amount exceeds balance");
        pay.settleWithAuthorization(i, s);
        ChainPeTypes.PaymentIntent memory j = _intent("ia");
        vm.prank(payer);
        vm.expectRevert("ERC20: transfer amount exceeds allowance");
        pay.settleWithAllowance(j);
    }

    function test_PausedContract_BlocksSettlementOnly() public {
        ChainPeTypes.PaymentIntent memory i = _intent("pc");
        bytes32 pid = _settle(i);
        pay.pause();
        ChainPeTypes.PaymentIntent memory j = _intent("pc2");
        bytes memory s = _sig(j);
        vm.prank(relayer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pay.settleWithAuthorization(j, s);
        vm.prank(payer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pay.settleWithAllowance(j);
        // exits and post-settlement actions still work
        vm.prank(payTo);
        token.approve(address(pay), 1);
        vm.prank(payTo);
        pay.refund(pid, 1);
        vm.prank(payTo);
        pay.recordDelivery(pid, keccak256("out"), "");
        vm.prank(payer);
        pay.confirmService(pid, ChainPePayment.Outcome.SATISFIED);
    }

    function test_FalseReturningTokenReverts() public {
        _deployStack(new MockFalseReturnToken());
        ChainPeTypes.PaymentIntent memory i = _intent("false");
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(token)));
        pay.settleWithAllowance(i);
    }

    // ================================================================ reentrancy (T1)

    function test_ReentrancyViaHookToken() public {
        MockHookToken hook = new MockHookToken();
        _deployStack(hook);
        ChainPeTypes.PaymentIntent memory inner = _intent("inner");
        ChainPeTypes.PaymentIntent memory outer = _intent("outer");
        bytes memory innerSig = _sig(inner);
        bytes memory outerSig = _sig(outer);

        bytes[3] memory reentries = [
            abi.encodeCall(ChainPePayment.settleWithAuthorization, (inner, innerSig)),
            abi.encodeCall(ChainPePayment.settleWithAllowance, (inner)),
            abi.encodeCall(ChainPePayment.refund, (bytes32(uint256(1)), 1))
        ];
        for (uint256 k = 0; k < reentries.length; ++k) {
            hook.setHook(address(pay), reentries[k]);
            vm.prank(relayer);
            vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
            pay.settleWithAuthorization(outer, outerSig);
        }
        // allowance path and refund are guarded too
        hook.setHook(address(pay), abi.encodeCall(ChainPePayment.settleWithAuthorization, (inner, innerSig)));
        vm.prank(payer);
        hook.approve(address(pay), PRICE);
        vm.prank(payer);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        pay.settleWithAllowance(outer);

        hook.setHook(address(0), "");
        bytes32 pid = _settle(outer);
        hook.setHook(address(pay), abi.encodeCall(ChainPePayment.refund, (pid, 1)));
        vm.prank(payTo);
        hook.approve(address(pay), 2);
        vm.prank(payTo);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        pay.refund(pid, 1);
    }

    // ================================================================ recordDelivery

    function test_RecordDelivery() public {
        bytes32 pid = _settle(_intent("d1"));
        vm.expectEmit(address(pay));
        emit DeliveryRecorded(pid, providerAgent, keccak256("output"), "ipfs://out");
        vm.prank(payTo);
        pay.recordDelivery(pid, keccak256("output"), "ipfs://out");
        assertEq(pay.getReceipt(pid).deliveryHash, keccak256("output"));
        vm.prank(payTo);
        vm.expectRevert(ChainPePayment.DeliveryAlreadyRecorded.selector);
        pay.recordDelivery(pid, keccak256("again"), "");
    }

    function test_RecordDelivery_ByOperatorAndErrors() public {
        bytes32 pid = _settle(_intent("d2"));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(E.NotProvider.selector, stranger));
        pay.recordDelivery(pid, keccak256("x"), "");
        vm.prank(providerOwner);
        vm.expectRevert(ChainPePayment.ZeroDeliveryHash.selector);
        pay.recordDelivery(pid, bytes32(0), "");
        vm.prank(providerOwner); // payee agent owner (operator), not payTo
        pay.recordDelivery(pid, keccak256("x"), "");
        vm.expectRevert(abi.encodeWithSelector(E.PaymentNotFound.selector, bytes32(uint256(9))));
        pay.recordDelivery(bytes32(uint256(9)), keccak256("x"), "");
    }

    // ================================================================ confirmService

    function test_ConfirmService_ByPayer_EmitsFeedbackEligible() public {
        ChainPeTypes.PaymentIntent memory i = _intent("c1");
        bytes32 pid = _settle(i);
        vm.expectEmit(address(pay));
        emit ServiceConfirmed(pid, providerAgent, payer, ChainPePayment.Outcome.SATISFIED);
        vm.expectEmit(address(pay));
        emit FeedbackEligible(i.requestId, providerAgent, payerWallet, payerAgent, pid, 1); // client = agentWallet
        vm.prank(payer);
        pay.confirmService(pid, ChainPePayment.Outcome.SATISFIED);
        assertEq(uint8(pay.getReceipt(pid).consumerOutcome), uint8(ChainPePayment.Outcome.SATISFIED));
        vm.prank(payer);
        vm.expectRevert(E.AlreadyConfirmed.selector);
        pay.confirmService(pid, ChainPePayment.Outcome.UNSATISFIED);
    }

    function test_ConfirmService_ByAgentWalletAndOperator_Unsatisfied() public {
        bytes32 p1 = _settle(_intent("c2"));
        vm.expectEmit(address(pay));
        emit ServiceConfirmed(p1, providerAgent, payerWallet, ChainPePayment.Outcome.UNSATISFIED);
        vm.prank(payerWallet);
        pay.confirmService(p1, ChainPePayment.Outcome.UNSATISFIED); // negative signal is allowed
        address op = makeAddr("payerOperator");
        id.setOperator(payerAgent, op, true);
        bytes32 p2 = _settle(_intent("c3"));
        vm.prank(op);
        pay.confirmService(p2, ChainPePayment.Outcome.SATISFIED);
    }

    function test_ConfirmService_Errors() public {
        bytes32 pid = _settle(_intent("c4"));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(E.NotConsumer.selector, stranger));
        pay.confirmService(pid, ChainPePayment.Outcome.SATISFIED);
        vm.prank(payTo); // the provider cannot confirm its own job
        vm.expectRevert(abi.encodeWithSelector(E.NotConsumer.selector, payTo));
        pay.confirmService(pid, ChainPePayment.Outcome.SATISFIED);
        vm.prank(payer);
        vm.expectRevert(ChainPePayment.InvalidOutcome.selector);
        pay.confirmService(pid, ChainPePayment.Outcome.NONE);
        vm.expectRevert(abi.encodeWithSelector(E.PaymentNotFound.selector, bytes32(0)));
        pay.confirmService(bytes32(0), ChainPePayment.Outcome.SATISFIED);
    }

    function test_ConfirmService_NoIdentityOrNoWallet_ClientIsPayer() public {
        ChainPeTypes.PaymentIntent memory i = _intent("c5");
        i.payerAgentId = 0;
        bytes32 pid = _settle(i);
        vm.prank(payerWallet); // without an identity, only the payer itself
        vm.expectRevert(abi.encodeWithSelector(E.NotConsumer.selector, payerWallet));
        pay.confirmService(pid, ChainPePayment.Outcome.SATISFIED);
        vm.expectEmit(address(pay));
        emit FeedbackEligible(i.requestId, providerAgent, payer, 0, pid, 1);
        vm.prank(payer);
        pay.confirmService(pid, ChainPePayment.Outcome.SATISFIED);

        ChainPeTypes.PaymentIntent memory j = _intent("c6");
        bytes32 p2 = _settle(j);
        id.setAgentWallet(payerAgent, address(0)); // identity exists, wallet unset
        vm.expectEmit(address(pay));
        emit FeedbackEligible(j.requestId, providerAgent, payer, payerAgent, p2, 1);
        vm.prank(payer);
        pay.confirmService(p2, ChainPePayment.Outcome.SATISFIED);
    }

    // ================================================================ refund (direct mode)

    function test_Refund_PartialThenFull() public {
        ChainPeTypes.PaymentIntent memory i = _intent("r1");
        bytes32 pid = _settle(i);
        vm.prank(payTo);
        token.approve(address(pay), PRICE);
        vm.expectEmit(address(pay));
        emit PaymentRefunded(pid, payer, 20_000, 20_000);
        vm.prank(payTo);
        pay.refund(pid, 20_000);
        _assertReceipt(pid, i, 20_000, ChainPePayment.ReceiptStatus.PARTIALLY_REFUNDED);
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.RefundExceedsPayment.selector, 30_000));
        pay.refund(pid, 30_001);
        vm.expectEmit(address(pay));
        emit PaymentRefunded(pid, payer, 30_000, PRICE);
        vm.prank(payTo);
        pay.refund(pid, 30_000);
        _assertReceipt(pid, i, PRICE, ChainPePayment.ReceiptStatus.REFUNDED);
        assertEq(token.balanceOf(payer), 10_000_000);
        assertEq(token.balanceOf(payTo), 0);
        assertEq(token.balanceOf(address(pay)), 0, "I-1");
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.RefundExceedsPayment.selector, 0));
        pay.refund(pid, 1);
    }

    function test_Refund_Errors() public {
        bytes32 pid = _settle(_intent("r2"));
        vm.prank(providerOwner); // only payTo holds the money
        vm.expectRevert(abi.encodeWithSelector(E.NotProvider.selector, providerOwner));
        pay.refund(pid, 1);
        vm.prank(payTo);
        vm.expectRevert(E.ZeroAmount.selector);
        pay.refund(pid, 0);
        vm.prank(payTo); // no approval
        vm.expectRevert("ERC20: transfer amount exceeds allowance");
        pay.refund(pid, 1);
        vm.expectRevert(abi.encodeWithSelector(E.PaymentNotFound.selector, bytes32(uint256(3))));
        pay.refund(bytes32(uint256(3)), 1);
    }

    function test_Refund_WorksWhilePaused() public {
        bytes32 pid = _settle(_intent("r3"));
        pay.pause();
        vm.prank(payTo);
        token.approve(address(pay), PRICE);
        vm.prank(payTo);
        pay.refund(pid, PRICE);
        assertEq(pay.payerRefunded(pid), PRICE);
    }

    // ================================================================ fuzz

    function testFuzz_Amounts(uint256 amount) public {
        amount = bound(amount, 1, 2 ** 128);
        bytes32 sid = _publish("fuzz", amount, 1);
        token.mint(payer, amount);
        ChainPeTypes.PaymentIntent memory i = _intent(bytes32(amount));
        i.serviceId = sid;
        i.amount = amount;
        uint256 before = token.balanceOf(payer);
        bytes32 pid = _settle(i);
        assertEq(token.balanceOf(payer), before - amount);
        assertEq(token.balanceOf(payTo), amount);
        assertEq(token.balanceOf(address(pay)), 0, "I-1");
        assertEq(pay.getReceipt(pid).amount, amount);
    }

    function testFuzz_TimeWindows(uint64 afterOffset, uint64 beforeOffset, bool afterInPast, bool beforeInFuture)
        public
    {
        uint64 now_ = uint64(block.timestamp);
        afterOffset = uint64(bound(afterOffset, 0, 10 days));
        beforeOffset = uint64(bound(beforeOffset, 0, 10 days));
        ChainPeTypes.PaymentIntent memory i = _intent("tw");
        i.validAfter = afterInPast ? now_ - afterOffset : now_ + afterOffset;
        i.validBefore = beforeInFuture ? now_ + beforeOffset : now_ - beforeOffset;
        bytes memory s = _sig(i);
        vm.prank(relayer);
        if (now_ <= i.validAfter) {
            vm.expectRevert(abi.encodeWithSelector(E.IntentNotYetValid.selector, i.validAfter));
        } else if (now_ >= i.validBefore) {
            vm.expectRevert(abi.encodeWithSelector(E.IntentExpired.selector, i.validBefore));
        } else if (i.validBefore - i.validAfter > 7 days) {
            vm.expectRevert(E.IntentLifetimeTooLong.selector);
        }
        pay.settleWithAuthorization(i, s);
        assertEq(token.balanceOf(address(pay)), 0, "I-1");
    }

    // ================================================================ request uniqueness per (payer, payerAgentId)

    /// Without this key the attacker's 1-unit payment burned the victim's quoted requestId (victim: RequestAlreadyPaid).
    function test_T210_AttackerPayingFirstDoesNotBlockVictim() public {
        ChainPeTypes.PaymentIntent memory v = _intent("quoted");
        (address attacker, uint256 attackerAgent, bytes32 cheap) = _attackerSetup();
        ChainPeTypes.PaymentIntent memory a = _griefIntent(v, attacker, attackerAgent, cheap);
        vm.startPrank(attacker);
        token.approve(address(pay), 1);
        bytes32 apid = pay.settleWithAllowance(a);
        vm.stopPrank();
        assertEq(pay.paymentOf(attacker, attackerAgent, v.requestId), apid);
        assertEq(pay.paymentOf(payer, payerAgent, v.requestId), bytes32(0));

        bytes32 vpid = _settle(v); // the victim's payment still goes through
        assertEq(pay.paymentOf(payer, payerAgent, v.requestId), vpid);
        assertEq(pay.paymentOf(attacker, attackerAgent, v.requestId), apid);
        assertEq(token.balanceOf(payTo), PRICE);
    }

    /// The same payer + agent reusing a requestId (new salt) still reverts, on both entry points.
    function test_T210_SamePayerReuseStillReverts() public {
        ChainPeTypes.PaymentIntent memory i = _intent("reuse");
        bytes32 pid = _settle(i);
        i.salt = keccak256("salt 2");
        bytes memory err = abi.encodeWithSelector(E.RequestAlreadyPaid.selector, payer, payerAgent, i.requestId, pid);
        _expectSettleRevert(i, err);
        vm.startPrank(payer);
        token.approve(address(pay), PRICE);
        vm.expectRevert(err);
        pay.settleWithAllowance(i);
        vm.stopPrank();
    }

    function testFuzz_T210_KeyIsolation(address otherPayer, uint256 otherAgent, bytes32 otherRequest) public {
        ChainPeTypes.PaymentIntent memory i = _intent("fuzz");
        bytes32 pid = _settle(i);
        bool same = otherPayer == payer && otherAgent == payerAgent && otherRequest == i.requestId;
        assertEq(pay.paymentOf(otherPayer, otherAgent, otherRequest), same ? pid : bytes32(0));
        assertEq(pay.paymentOf(payer, payerAgent, i.requestId), pid);
    }

    // ================================================================ payerAgentId bound to the payer

    event PolicyContractSet(address indexed policy);

    function test_T211_PayerAgentPaths() public {
        // owner (fixture: payer owns payerAgent)
        _settle(_intent("owner"));
        // agent wallet that is not the owner
        uint256 walletAgent = id.register(stranger, "https://w.example/agent.json");
        id.setAgentWallet(walletAgent, payer);
        ChainPeTypes.PaymentIntent memory i = _intent("wallet");
        i.payerAgentId = walletAgent;
        _settle(i);
        // approved operator
        uint256 opAgent = id.register(stranger, "https://op.example/agent.json");
        id.setOperator(opAgent, payer, true);
        i = _intent("operator");
        i.payerAgentId = opAgent;
        _settle(i);
        // no agent
        i = _intent("none");
        i.payerAgentId = 0;
        _settle(i);
    }

    function test_T211_PayerAgentMismatch() public {
        ChainPeTypes.PaymentIntent memory i = _intent("steal");
        i.payerAgentId = providerAgent; // someone else's agent
        _expectSettleRevert(i, abi.encodeWithSelector(E.PayerAgentMismatch.selector, payer, providerAgent));
        vm.startPrank(payer);
        token.approve(address(pay), PRICE);
        vm.expectRevert(abi.encodeWithSelector(E.PayerAgentMismatch.selector, payer, providerAgent));
        pay.settleWithAllowance(i);
        vm.stopPrank();
        // an agent id that does not exist: the upstream registry reverts inside; still PayerAgentMismatch
        i.payerAgentId = 999_999;
        _expectSettleRevert(i, abi.encodeWithSelector(E.PayerAgentMismatch.selector, payer, uint256(999_999)));
    }

    function test_T211_PolicyContract_SetOnce() public {
        MockPolicyWiring pol = new MockPolicyWiring(address(pay), address(0));
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, bytes32(0))
        );
        pay.setPolicyContract(address(pol));
        vm.expectRevert(ChainPePayment.ConfigMismatch.selector);
        pay.setPolicyContract(address(0));
        vm.expectRevert(ChainPePayment.ConfigMismatch.selector);
        pay.setPolicyContract(stranger); // an EOA
        vm.expectRevert(ChainPePayment.ConfigMismatch.selector);
        pay.setPolicyContract(address(token)); // a contract without payment()
        MockPolicyWiring wrong = new MockPolicyWiring(stranger, address(0));
        vm.expectRevert(ChainPePayment.ConfigMismatch.selector);
        pay.setPolicyContract(address(wrong));
        vm.expectEmit(address(pay));
        emit PolicyContractSet(address(pol));
        pay.setPolicyContract(address(pol));
        assertEq(pay.policyContract(), address(pol));
        vm.expectRevert(abi.encodeWithSelector(E.PolicyContractAlreadySet.selector, address(pol)));
        pay.setPolicyContract(address(wrong));
    }

    /// The policy pays as itself for any agent: PaymentPolicy binds the agent through the session (isAuthorizedOrOwner at creation).
    function test_T211_PolicyPayerSkipsBinding() public {
        MockPolicyWiring pol = new MockPolicyWiring(address(pay), address(0));
        token.mint(address(pol), PRICE * 2);
        pol.approve(address(token), address(pay), PRICE * 2);
        ChainPeTypes.PaymentIntent memory i = _intent("policy");
        i.payer = address(pol);
        i.payerAgentId = providerAgent; // not bound to the policy contract
        bytes memory call = abi.encodeCall(ChainPePayment.settleWithAllowance, (i));
        // before setPolicyContract the policy is an ordinary payer
        vm.expectRevert(abi.encodeWithSelector(E.PayerAgentMismatch.selector, address(pol), providerAgent));
        pol.exec(address(pay), call);
        pay.setPolicyContract(address(pol));
        pol.exec(address(pay), call);
        assertEq(pay.paymentOf(address(pol), providerAgent, i.requestId), pay.hashIntent(i));
    }
}
