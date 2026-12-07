// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AgentPaymentEscrow} from "../src/AgentPaymentEscrow.sol";
import {ChainPeAccessControl} from "../src/ChainPeAccessControl.sol";
import {ChainPeTypes} from "../src/ChainPeTypes.sol";
import "../src/ChainPeErrors.sol" as E;
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IValidationRegistry} from "../src/interfaces/IValidationRegistry.sol";
import {MockFiatToken, MockHookToken, MockFalseReturnToken} from "./mocks/MockFiatToken.sol";
import {MockIdentityRegistry} from "./mocks/MockIdentityRegistry.sol";
import {MockPolicyWiring} from "./mocks/MockPolicyWiring.sol";
import {EscrowFixture} from "./utils/EscrowFixture.sol";

/// AgentPaymentEscrow.
/// Every transition and forbidden transition, deadline boundaries, validation release, dispute splits, pause rules, reentrancy.
contract AgentPaymentEscrowTest is EscrowFixture {
    using SafeERC20 for IERC20;

    event EscrowFunded(
        bytes32 indexed paymentId,
        bytes32 indexed requestId,
        bytes32 indexed serviceId,
        uint256 payerAgentId,
        uint256 payeeAgentId,
        address payer,
        address payTo,
        uint256 amount,
        uint64 completionDeadline,
        address relayer
    );
    event CompletionSubmitted(
        bytes32 indexed paymentId,
        uint256 indexed payeeAgentId,
        bytes32 evidenceHash,
        string evidenceURI,
        bytes32 validationRequestHash,
        uint64 reviewDeadline
    );
    event CompletionConfirmed(bytes32 indexed paymentId, address indexed confirmer);
    event EscrowReleased(bytes32 indexed paymentId, address indexed payTo, uint256 amount, uint8 reason);
    event EscrowRefunded(bytes32 indexed paymentId, address indexed payer, uint256 amount, uint8 reason);
    event DisputeOpened(
        bytes32 indexed paymentId, address indexed opener, bytes32 reasonHash, string reasonURI, uint64 disputeDeadline
    );
    event DisputeResolved(
        bytes32 indexed paymentId,
        uint16 payerShareBps,
        uint256 toPayer,
        uint256 toPayTo,
        bytes32 rulingHash,
        bool byTimeout
    );
    event FeedbackEligible(
        bytes32 indexed requestId,
        uint256 indexed payeeAgentId,
        address indexed client,
        uint256 payerAgentId,
        bytes32 paymentId,
        uint8 evidenceLevel
    );

    bytes32 internal constant EV = keccak256("evidence");

    // ================================================================ construction, admin, hashing

    function test_Constructor() public view {
        assertEq(address(esc.token()), address(token));
        assertEq(address(esc.serviceRegistry()), address(sr));
        assertEq(address(esc.identityRegistry()), address(id.registry()));
        assertEq(address(esc.validationRegistry()), address(vr));
        assertTrue(esc.hasRole(esc.DEFAULT_ADMIN_ROLE(), address(this)));
        assertTrue(esc.hasRole(esc.PAUSER_ROLE(), address(this)));
        assertTrue(esc.hasRole(esc.ARBITER_ROLE(), arbiter));
        assertEq(esc.ARBITER_ROLE(), keccak256("ARBITER_ROLE"));
        assertEq(esc.DISPUTE_RESOLUTION_WINDOW(), 7 days);
        assertEq(esc.VALIDATION_GRACE(), 600);
        assertEq(esc.EVIDENCE_ESCROW_RELEASED(), 2);
        assertEq(esc.EVIDENCE_ESCROW_VALIDATED(), 3);
        assertEq(esc.EVIDENCE_ESCROW_REFUNDED_OR_RESOLVED(), 4);
    }

    function test_Constructor_ConfigMismatch() public {
        IIdentityRegistry reg = id.registry();
        IValidationRegistry v = IValidationRegistry(address(vr));
        MockFiatToken other = new MockFiatToken();
        vm.expectRevert(AgentPaymentEscrow.ConfigMismatch.selector);
        new AgentPaymentEscrow(IERC20(address(other)), sr, reg, v);
        MockIdentityRegistry otherId = new MockIdentityRegistry();
        vm.expectRevert(AgentPaymentEscrow.ConfigMismatch.selector);
        new AgentPaymentEscrow(IERC20(address(token)), sr, IIdentityRegistry(address(otherId)), v);
        vm.expectRevert(AgentPaymentEscrow.ConfigMismatch.selector);
        new AgentPaymentEscrow(IERC20(address(token)), sr, reg, IValidationRegistry(address(0)));
        ServiceRegistry zeroTokenSr = new ServiceRegistry(reg, address(0));
        vm.expectRevert(AgentPaymentEscrow.ConfigMismatch.selector);
        new AgentPaymentEscrow(IERC20(address(0)), zeroTokenSr, reg, v);
    }

    function test_Admin_PauseRoleAndRenounce() public {
        bytes32 pauser = esc.PAUSER_ROLE();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, pauser));
        esc.pause();
        esc.pause();
        assertTrue(esc.paused());
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, pauser));
        esc.unpause();
        esc.unpause();
        assertFalse(esc.paused());
        bytes32 admin = esc.DEFAULT_ADMIN_ROLE();
        vm.expectRevert(ChainPeAccessControl.CannotRenounceAdmin.selector);
        esc.renounceRole(admin, address(this));
    }

    function test_HashIntent_Eip712EscrowDomain() public view {
        ChainPeTypes.PaymentIntent memory i = _eIntent("h");
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("ChainPe"),
                keccak256("1"),
                block.chainid,
                address(esc)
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
        assertEq(esc.hashIntent(i), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        assertTrue(esc.hashIntent(i) != pay.hashIntent(i), "domain binds the receiving contract");
    }

    // ================================================================ funding

    function test_FundWithAuthorization() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("f1");
        bytes32 pid = esc.hashIntent(i);
        bytes memory s = _eSig(i);
        uint256 payerBefore = token.balanceOf(payer);
        vm.expectEmit(address(esc));
        emit EscrowFunded(
            pid, i.requestId, serviceId, payerAgent, providerAgent, payer, payTo, PRICE, uint64(T0 + 600), relayer
        );
        vm.prank(relayer);
        assertEq(esc.fundWithAuthorization(i, s), pid);
        assertEq(token.balanceOf(payer), payerBefore - PRICE);
        assertEq(token.balanceOf(address(esc)), PRICE);
        assertEq(token.balanceOf(relayer), 0);
        assertTrue(token.authorizationState(payer, pid));
        assertEq(esc.paymentOf(payer, payerAgent, i.requestId), pid);

        AgentPaymentEscrow.Escrow memory e = esc.getEscrow(pid);
        assertEq(e.requestId, i.requestId);
        assertEq(e.serviceId, serviceId);
        assertEq(e.payerAgentId, payerAgent);
        assertEq(e.payeeAgentId, providerAgent);
        assertEq(e.payer, payer);
        assertEq(e.payTo, payTo);
        assertEq(e.amount, PRICE);
        assertEq(uint8(e.status), uint8(AgentPaymentEscrow.Status.FUNDED));
        assertEq(e.fundedAt, T0);
        assertEq(e.completionDeadline, T0 + 600);
        assertEq(e.reviewWindow, 120);
        assertEq(e.reviewDeadline, 0);
        assertEq(e.disputeDeadline, 0);
        assertEq(e.requiredValidator, address(0));
        assertEq(e.minValidationScore, 0);
        assertEq(e.evidenceHash, bytes32(0));
        assertEq(e.validationRequestHash, bytes32(0));
        assertEq(e.payerShareBps, 0);
        assertEq(esc.payerRefunded(pid), 0);
    }

    function test_FundWithAllowance() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("f2");
        vm.prank(payer);
        token.approve(address(esc), PRICE);
        vm.expectEmit(address(esc));
        emit EscrowFunded(
            esc.hashIntent(i), i.requestId, serviceId, payerAgent, providerAgent, payer, payTo, PRICE, uint64(T0 + 600), payer
        );
        vm.prank(payer);
        bytes32 pid = esc.fundWithAllowance(i);
        assertEq(token.balanceOf(address(esc)), PRICE);
        assertEq(uint8(_status(pid)), uint8(AgentPaymentEscrow.Status.FUNDED));
    }

    function test_FundWithAllowance_PayerMismatchFirst() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("f3");
        i.mode = ChainPeTypes.Mode.DIRECT; // would be WrongMode, but the caller check comes first
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(E.PayerMismatch.selector, payer, stranger));
        esc.fundWithAllowance(i);
    }

    function test_FundWithAllowance_FalseReturnToken() public {
        _deployStack(new MockFalseReturnToken());
        _deployEscrow();
        ChainPeTypes.PaymentIntent memory i = _eIntent("ft");
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(token)));
        esc.fundWithAllowance(i);
    }

    function _expectFundRevert(ChainPeTypes.PaymentIntent memory i, bytes memory err) internal {
        bytes memory s = _eSig(i);
        vm.prank(relayer);
        vm.expectRevert(err);
        esc.fundWithAuthorization(i, s);
    }

    function test_Fund_IntentChecks() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("c");
        i.mode = ChainPeTypes.Mode.DIRECT;
        _expectFundRevert(i, abi.encodeWithSelector(E.WrongMode.selector));

        i = _eIntent("c");
        i.validAfter = uint64(block.timestamp); // boundary: now == validAfter is not yet valid
        _expectFundRevert(i, abi.encodeWithSelector(E.IntentNotYetValid.selector, i.validAfter));
        i = _eIntent("c");
        i.validBefore = uint64(block.timestamp); // boundary: now == validBefore is expired
        _expectFundRevert(i, abi.encodeWithSelector(E.IntentExpired.selector, i.validBefore));
        i = _eIntent("c");
        i.validAfter = uint64(block.timestamp - 7 days);
        i.validBefore = uint64(block.timestamp + 1);
        _expectFundRevert(i, abi.encodeWithSelector(E.IntentLifetimeTooLong.selector));

        i = _eIntent("c");
        i.amount = 0;
        _expectFundRevert(i, abi.encodeWithSelector(E.ZeroAmount.selector));
        i = _eIntent("c");
        i.payeeAgentId = 0;
        _expectFundRevert(i, abi.encodeWithSelector(E.ZeroPayeeAgent.selector));
    }

    function test_Fund_ServiceChecks() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("s");
        i.serviceId = keccak256("unknown");
        _expectFundRevert(i, abi.encodeWithSelector(E.ServiceInactive.selector, i.serviceId));

        bytes32 directOnly = _publishEscrow("direct-only", PRICE, 1, address(0), 0, 600, 120);
        i = _eIntentFor(directOnly, "s");
        _expectFundRevert(i, abi.encodeWithSelector(E.ServiceModeNotAccepted.selector, directOnly, uint8(1)));

        i = _eIntent("s");
        i.payeeAgentId = payerAgent;
        _expectFundRevert(i, abi.encodeWithSelector(E.PayeeAgentMismatch.selector, providerAgent, payerAgent));
        i = _eIntent("s");
        i.payTo = stranger;
        _expectFundRevert(i, abi.encodeWithSelector(E.PayToMismatch.selector, payTo, stranger));
        i = _eIntent("s");
        i.amount = PRICE + 1;
        _expectFundRevert(i, abi.encodeWithSelector(E.PriceMismatch.selector, PRICE, PRICE + 1));

        vm.prank(providerOwner);
        sr.setServiceActive(serviceId, false);
        i = _eIntent("s");
        _expectFundRevert(i, abi.encodeWithSelector(E.ServiceInactive.selector, serviceId));
    }

    function test_Fund_DuplicatePaymentAndRequest() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("dup");
        bytes32 pid = _fund(i);
        // same intent: the payment id exists (checked before the request id)
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(E.PaymentAlreadyExists.selector, pid));
        esc.fundWithAllowance(i);
        // same request, new salt: duplicate-payment protection
        i.salt = keccak256("other salt");
        _expectFundRevert(i, abi.encodeWithSelector(E.RequestAlreadyPaid.selector, payer, payerAgent, i.requestId, pid));
    }

    function test_Fund_BadTokenSignature() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("bad");
        bytes memory s = _eSig(i);
        i.salt = keccak256("tampered"); // changes the intent hash = nonce: the signature no longer matches
        vm.prank(relayer);
        vm.expectRevert("FiatTokenV2: invalid signature");
        esc.fundWithAuthorization(i, s);
        // a signature for the payment contract does not work on the escrow (different domain = different nonce)
        i = _eIntent("bad2");
        Auth memory a = Auth(i.payer, address(pay), i.amount, i.validAfter, i.validBefore, pay.hashIntent(i));
        s = _signReceive(token, payerPk, a);
        vm.prank(relayer);
        vm.expectRevert("FiatTokenV2: invalid signature");
        esc.fundWithAuthorization(i, s);
    }

    function test_Fund_Paused() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("p");
        bytes memory s = _eSig(i);
        esc.pause();
        vm.prank(relayer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        esc.fundWithAuthorization(i, s);
        vm.prank(payer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        esc.fundWithAllowance(i);
    }

    /// A.2: the escrow snapshots the service terms; later edits by the provider do not change an open job.
    function test_Fund_SnapshotsServiceTerms() public {
        bytes32 pid = _fund(_eIntentFor(validated, "snap"));
        ServiceRegistry.ServiceInput memory input = ServiceRegistry.ServiceInput({
            name: "validated",
            price: PRICE,
            category: keccak256("research"),
            modes: 2,
            requiredValidator: address(0),
            minValidationScore: 0,
            completionWindow: 30 days,
            reviewWindow: 7 days,
            endpoint: "https://provider.example/research",
            metadataURI: "",
            metadataHash: bytes32(0)
        });
        vm.prank(providerOwner);
        sr.updateService(validated, input);
        AgentPaymentEscrow.Escrow memory e = esc.getEscrow(pid);
        assertEq(e.completionDeadline, T0 + 600);
        assertEq(e.reviewWindow, 1800);
        assertEq(e.requiredValidator, validator);
        assertEq(e.minValidationScore, MIN_SCORE);
    }

    // ================================================================ submitCompletion

    function test_SubmitCompletion() public {
        bytes32 pid = _fund(_eIntent("s1"));
        vm.warp(T0 + 100);
        vm.expectEmit(address(esc));
        emit CompletionSubmitted(pid, providerAgent, EV, "ipfs://ev", bytes32(uint256(7)), uint64(T0 + 100 + 120));
        vm.prank(payTo);
        esc.submitCompletion(pid, EV, "ipfs://ev", bytes32(uint256(7))); // no validator: the hash is optional, stored as given
        AgentPaymentEscrow.Escrow memory e = esc.getEscrow(pid);
        assertEq(uint8(e.status), uint8(AgentPaymentEscrow.Status.SUBMITTED));
        assertEq(e.evidenceHash, EV);
        assertEq(e.validationRequestHash, bytes32(uint256(7)));
        assertEq(e.reviewDeadline, T0 + 220);
    }

    function test_SubmitCompletion_ByOwnerAndOperator() public {
        bytes32 a = _fund(_eIntent("o1"));
        vm.prank(providerOwner);
        esc.submitCompletion(a, EV, "", bytes32(0));
        address op = makeAddr("op");
        id.setOperator(providerAgent, op, true);
        bytes32 b = _fund(_eIntent("o2"));
        vm.prank(op);
        esc.submitCompletion(b, EV, "", bytes32(0));
        assertEq(uint8(_status(b)), uint8(AgentPaymentEscrow.Status.SUBMITTED));
    }

    function test_SubmitCompletion_Rejections() public {
        bytes32 pid = _fund(_eIntent("r"));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(E.NotProvider.selector, stranger));
        esc.submitCompletion(pid, EV, "", bytes32(0));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(E.NotProvider.selector, payer));
        esc.submitCompletion(pid, EV, "", bytes32(0));
        vm.prank(payTo);
        vm.expectRevert(AgentPaymentEscrow.ZeroEvidenceHash.selector);
        esc.submitCompletion(pid, bytes32(0), "", bytes32(0));
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.PaymentNotFound.selector, bytes32(uint256(1))));
        esc.submitCompletion(bytes32(uint256(1)), EV, "", bytes32(0));
        vm.prank(payTo);
        esc.submitCompletion(pid, EV, "", bytes32(0));
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.SUBMITTED)));
        esc.submitCompletion(pid, EV, "", bytes32(0));
    }

    function test_SubmitCompletion_DeadlineBoundary() public {
        bytes32 a = _fund(_eIntent("d1"));
        bytes32 b = _fund(_eIntent("d2"));
        vm.warp(T0 + 600); // == completionDeadline: still allowed
        vm.prank(payTo);
        esc.submitCompletion(a, EV, "", bytes32(0));
        vm.warp(T0 + 601);
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.TooLate.selector, uint64(T0 + 600)));
        esc.submitCompletion(b, EV, "", bytes32(0));
    }

    function test_SubmitCompletion_ValidationHashRule() public {
        bytes32 pid = _fund(_eIntentFor(validated, "v"));
        bytes32 good = keccak256(abi.encode("chainpe.validation.v1", block.chainid, pid, EV));
        assertEq(esc.validationRequestHashFor(pid, EV), good);
        bytes32[3] memory bad = [bytes32(0), keccak256("x"), keccak256(abi.encode("chainpe.validation.v1", 1, pid, EV))];
        for (uint256 k = 0; k < 3; ++k) {
            vm.prank(payTo);
            vm.expectRevert(abi.encodeWithSelector(E.ValidationNotSatisfied.selector, bad[k]));
            esc.submitCompletion(pid, EV, "", bad[k]);
        }
        vm.prank(payTo);
        esc.submitCompletion(pid, EV, "", good);
        assertEq(esc.getEscrow(pid).validationRequestHash, good);
    }

    function test_SubmitCompletion_Paused() public {
        bytes32 pid = _fund(_eIntent("sp"));
        esc.pause();
        vm.prank(payTo);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        esc.submitCompletion(pid, EV, "", bytes32(0));
    }

    // ================================================================ confirmCompletion

    function test_ConfirmCompletion() public {
        bytes32 pid = _submitted(serviceId, "c1");
        ChainPeTypes.PaymentIntent memory i = _eIntent("c1");
        vm.expectEmit(address(esc));
        emit CompletionConfirmed(pid, payer);
        vm.expectEmit(address(esc));
        emit EscrowReleased(pid, payTo, PRICE, 1);
        vm.expectEmit(address(esc));
        emit FeedbackEligible(i.requestId, providerAgent, payerWallet, payerAgent, pid, 2);
        vm.prank(payer);
        esc.confirmCompletion(pid);
        assertEq(token.balanceOf(payTo), PRICE);
        assertEq(token.balanceOf(address(esc)), 0);
        assertEq(uint8(_status(pid)), uint8(AgentPaymentEscrow.Status.RELEASED));
        assertEq(esc.payerRefunded(pid), 0);
    }

    function test_ConfirmCompletion_ConsumerIdentities() public {
        bytes32 a = _submitted(serviceId, "w");
        vm.prank(payerWallet); // the payer agent's wallet
        esc.confirmCompletion(a);
        address op = makeAddr("payer-op");
        id.setOperator(payerAgent, op, true);
        bytes32 b = _submitted(serviceId, "op");
        vm.prank(op);
        esc.confirmCompletion(b);
        assertEq(uint8(_status(b)), uint8(AgentPaymentEscrow.Status.RELEASED));
        bytes32 c = _submitted(serviceId, "rej");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(E.NotConsumer.selector, stranger));
        esc.confirmCompletion(c);
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.NotConsumer.selector, payTo));
        esc.confirmCompletion(c);
    }

    /// FeedbackEligible.client = payer when the payer has no identity, or when its agentWallet is unset.
    function test_ConfirmCompletion_ClientFallsBackToPayer() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("anon");
        i.payerAgentId = 0;
        bytes32 pid = _fund(i);
        vm.prank(payTo);
        esc.submitCompletion(pid, EV, "", bytes32(0));
        vm.prank(stranger); // no identity: only the payer is the consumer
        vm.expectRevert(abi.encodeWithSelector(E.NotConsumer.selector, stranger));
        esc.confirmCompletion(pid);
        vm.expectEmit(address(esc));
        emit FeedbackEligible(i.requestId, providerAgent, payer, 0, pid, 2);
        vm.prank(payer);
        esc.confirmCompletion(pid);

        id.setAgentWallet(payerAgent, address(0));
        bytes32 pid2 = _submitted(serviceId, "unset");
        vm.expectEmit(address(esc));
        emit FeedbackEligible(_eIntent("unset").requestId, providerAgent, payer, payerAgent, pid2, 2);
        vm.prank(payer);
        esc.confirmCompletion(pid2);
    }

    function test_ConfirmCompletion_StateAndDeadline() public {
        bytes32 f = _fund(_eIntent("funded"));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.FUNDED)));
        esc.confirmCompletion(f);
        bytes32 a = _submitted(serviceId, "b1");
        bytes32 b = _submitted(serviceId, "b2");
        vm.warp(T0 + 120); // == reviewDeadline: allowed
        vm.prank(payer);
        esc.confirmCompletion(a);
        vm.warp(T0 + 121);
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(E.TooLate.selector, uint64(T0 + 120)));
        esc.confirmCompletion(b);
    }

    function test_ConfirmCompletion_Paused() public {
        bytes32 pid = _submitted(serviceId, "cp");
        esc.pause();
        vm.prank(payer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        esc.confirmCompletion(pid);
    }

    // ================================================================ dispute

    function test_Dispute() public {
        bytes32 pid = _submitted(serviceId, "d");
        vm.warp(T0 + 120); // == reviewDeadline: allowed
        vm.expectEmit(address(esc));
        emit DisputeOpened(pid, payer, keccak256("reason"), "ipfs://reason", uint64(T0 + 120 + 7 days));
        vm.prank(payer);
        esc.dispute(pid, keccak256("reason"), "ipfs://reason");
        AgentPaymentEscrow.Escrow memory e = esc.getEscrow(pid);
        assertEq(uint8(e.status), uint8(AgentPaymentEscrow.Status.DISPUTED));
        assertEq(e.disputeDeadline, T0 + 120 + 7 days);
        assertEq(token.balanceOf(address(esc)), PRICE);
    }

    function test_Dispute_Rejections() public {
        bytes32 f = _fund(_eIntent("df"));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.FUNDED)));
        esc.dispute(f, bytes32(0), "");
        bytes32 pid = _submitted(serviceId, "dr");
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.NotConsumer.selector, payTo));
        esc.dispute(pid, bytes32(0), "");
        vm.warp(T0 + 121);
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(E.TooLate.selector, uint64(T0 + 120)));
        esc.dispute(pid, bytes32(0), "");
    }

    /// Spec fix: dispute is not pausable, otherwise a pause plus releaseAfterReview would pay a contested job.
    function test_Dispute_WorksWhenPaused() public {
        bytes32 pid = _submitted(serviceId, "dp");
        esc.pause();
        vm.prank(payerWallet);
        esc.dispute(pid, bytes32(0), "");
        assertEq(uint8(_status(pid)), uint8(AgentPaymentEscrow.Status.DISPUTED));
    }

    // ================================================================ releaseAfterReview

    function test_ReleaseAfterReview() public {
        bytes32 pid = _submitted(serviceId, "rr");
        vm.warp(T0 + 120); // == reviewDeadline: too early
        vm.expectRevert(abi.encodeWithSelector(E.TooEarly.selector, uint64(T0 + 120)));
        esc.releaseAfterReview(pid);
        vm.warp(T0 + 121);
        esc.pause(); // keeper exit: never pausable
        vm.expectEmit(address(esc));
        emit EscrowReleased(pid, payTo, PRICE, 2);
        vm.expectEmit(address(esc));
        emit FeedbackEligible(_eIntent("rr").requestId, providerAgent, payerWallet, payerAgent, pid, 2);
        vm.prank(stranger);
        esc.releaseAfterReview(pid);
        assertEq(token.balanceOf(payTo), PRICE);
        assertEq(uint8(_status(pid)), uint8(AgentPaymentEscrow.Status.RELEASED));
    }

    function test_ReleaseAfterReview_WrongState() public {
        bytes32 f = _fund(_eIntent("rf"));
        vm.warp(T0 + 10_000);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.FUNDED)));
        esc.releaseAfterReview(f);
        vm.warp(T0);
        bytes32 d = _disputed("rd");
        vm.warp(T0 + 10_000);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.DISPUTED)));
        esc.releaseAfterReview(d);
        vm.expectRevert(abi.encodeWithSelector(E.PaymentNotFound.selector, bytes32(0)));
        esc.releaseAfterReview(bytes32(0));
    }

    // ================================================================ releaseWithValidation

    function _respond(bytes32 pid, address v, uint256 agentId, uint8 score, bytes32 responseHash, uint256 lastUpdate)
        internal
    {
        vr.set(esc.getEscrow(pid).validationRequestHash, v, agentId, score, responseHash, lastUpdate);
    }

    function test_ReleaseWithValidation() public {
        bytes32 pid = _submitted(validated, "v1"); // reviewWindow 1800: grace 600
        _respond(pid, validator, providerAgent, 92, keccak256("report"), T0 + 30);
        vm.warp(T0 + 599);
        vm.expectRevert(abi.encodeWithSelector(E.TooEarly.selector, uint64(T0 + 600)));
        esc.releaseWithValidation(pid);
        vm.warp(T0 + 600); // submittedAt + min(reviewWindow, 600)
        esc.pause(); // keeper exit: never pausable
        vm.expectEmit(address(esc));
        emit EscrowReleased(pid, payTo, PRICE, 3);
        vm.expectEmit(address(esc));
        emit FeedbackEligible(_eIntentFor(validated, "v1").requestId, providerAgent, payerWallet, payerAgent, pid, 3);
        vm.prank(stranger);
        esc.releaseWithValidation(pid);
        assertEq(token.balanceOf(payTo), PRICE);
        assertEq(uint8(_status(pid)), uint8(AgentPaymentEscrow.Status.RELEASED));
    }

    function test_ReleaseWithValidation_ShortReviewWindowGrace() public {
        bytes32 pid = _submitted(validShort, "vs"); // reviewWindow 120 < 600: grace 120
        _respond(pid, validator, providerAgent, MIN_SCORE, keccak256("r"), T0); // exactly the minimum passes
        vm.warp(T0 + 119);
        vm.expectRevert(abi.encodeWithSelector(E.TooEarly.selector, uint64(T0 + 120)));
        esc.releaseWithValidation(pid);
        vm.warp(T0 + 120);
        esc.releaseWithValidation(pid);
        assertEq(uint8(_status(pid)), uint8(AgentPaymentEscrow.Status.RELEASED));
    }

    function _expectNotSatisfied(bytes32 pid) internal {
        bytes32 h = esc.getEscrow(pid).validationRequestHash;
        vm.expectRevert(abi.encodeWithSelector(E.ValidationNotSatisfied.selector, h));
        esc.releaseWithValidation(pid);
    }

    function test_ReleaseWithValidation_Rejections() public {
        bytes32 pid = _submitted(validated, "vr");
        vm.warp(T0 + 600);
        _expectNotSatisfied(pid); // no request at all: the registry reverts "unknown" (caught)
        _respond(pid, stranger, providerAgent, 100, keccak256("r"), T0); // wrong validator
        _expectNotSatisfied(pid);
        _respond(pid, validator, providerAgent, MIN_SCORE - 1, keccak256("r"), T0); // low score
        _expectNotSatisfied(pid);
        _respond(pid, validator, providerAgent, 100, keccak256("r"), T0 - 1); // stale: answered before funding
        _expectNotSatisfied(pid);
        _respond(pid, validator, payerAgent, 100, keccak256("r"), T0); // wrong agent
        _expectNotSatisfied(pid);
        _respond(pid, validator, providerAgent, 100, bytes32(0), T0); // requested, no response yet (D-3)
        _expectNotSatisfied(pid);
        _respond(pid, validator, providerAgent, 100, keccak256("r"), T0); // all good
        esc.releaseWithValidation(pid);
    }

    /// A requested-but-unanswered validation passes response >= 0, so a zero minimum must not release without a responseHash.
    function test_ReleaseWithValidation_ZeroMinNeedsResponse() public {
        bytes32 zeroMin = _publishEscrow("zero-min", PRICE, 2, validator, 0, 600, 120);
        bytes32 pid = _submitted(zeroMin, "z");
        _respond(pid, validator, providerAgent, 0, bytes32(0), T0);
        vm.warp(T0 + 120);
        _expectNotSatisfied(pid);
        _respond(pid, validator, providerAgent, 0, keccak256("answered 0"), T0 + 1);
        esc.releaseWithValidation(pid);
    }

    function test_ReleaseWithValidation_NoValidatorRequired() public {
        bytes32 pid = _submitted(serviceId, "nv");
        _respond(pid, address(0), providerAgent, 100, keccak256("r"), T0); // even a matching zero validator
        vm.warp(T0 + 120);
        _expectNotSatisfied(pid);
    }

    function test_ReleaseWithValidation_WrongState() public {
        bytes32 f = _fund(_eIntentFor(validated, "vf"));
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.FUNDED)));
        esc.releaseWithValidation(f);
        bytes32 pid = _submitted(validated, "vd");
        _respond(pid, validator, providerAgent, 100, keccak256("r"), T0);
        vm.prank(payer); // the consumer disputes during the grace window: validation can no longer release
        esc.dispute(pid, bytes32(0), "");
        vm.warp(T0 + 600);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.DISPUTED)));
        esc.releaseWithValidation(pid);
    }

    // ================================================================ refundExpired

    function test_RefundExpired() public {
        bytes32 pid = _fund(_eIntent("x"));
        uint256 before = token.balanceOf(payer);
        vm.warp(T0 + 600); // == completionDeadline: too early
        vm.expectRevert(abi.encodeWithSelector(E.TooEarly.selector, uint64(T0 + 600)));
        esc.refundExpired(pid);
        vm.warp(T0 + 601);
        esc.pause(); // exit: never pausable
        vm.expectEmit(address(esc));
        emit EscrowRefunded(pid, payer, PRICE, 2);
        vm.expectEmit(address(esc));
        emit FeedbackEligible(_eIntent("x").requestId, providerAgent, payerWallet, payerAgent, pid, 4);
        vm.prank(stranger);
        esc.refundExpired(pid);
        assertEq(token.balanceOf(payer), before + PRICE);
        assertEq(uint8(_status(pid)), uint8(AgentPaymentEscrow.Status.REFUNDED));
        assertEq(esc.payerRefunded(pid), PRICE);
    }

    function test_RefundExpired_WrongState() public {
        bytes32 pid = _submitted(serviceId, "xs");
        vm.warp(T0 + 10_000);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.SUBMITTED)));
        esc.refundExpired(pid);
    }

    // ================================================================ cancelByProvider

    function test_CancelByProvider_FromFundedAndSubmitted() public {
        bytes32 a = _fund(_eIntent("k1"));
        bytes32 b = _submitted(serviceId, "k2");
        uint256 before = token.balanceOf(payer);
        esc.pause(); // exit: never pausable
        vm.expectEmit(address(esc));
        emit EscrowRefunded(a, payer, PRICE, 1);
        vm.expectEmit(address(esc));
        emit FeedbackEligible(_eIntent("k1").requestId, providerAgent, payerWallet, payerAgent, a, 4);
        vm.prank(payTo);
        esc.cancelByProvider(a);
        vm.prank(providerOwner);
        esc.cancelByProvider(b);
        assertEq(token.balanceOf(payer), before + 2 * PRICE);
        assertEq(uint8(_status(b)), uint8(AgentPaymentEscrow.Status.REFUNDED));
    }

    function test_CancelByProvider_Rejections() public {
        bytes32 pid = _fund(_eIntent("kr"));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(E.NotProvider.selector, payer));
        esc.cancelByProvider(pid);
        bytes32 d = _disputed("kd");
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.DISPUTED)));
        esc.cancelByProvider(d);
    }

    // ================================================================ disputes: arbiter and timeout

    function test_ResolveDispute_Rejections() public {
        bytes32 pid = _disputed("ar");
        vm.prank(stranger);
        vm.expectRevert(E.ArbiterOnly.selector);
        esc.resolveDispute(pid, 5000, bytes32(0));
        vm.prank(arbiter);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidBps.selector, uint16(10_001)));
        esc.resolveDispute(pid, 10_001, bytes32(0));
        bytes32 s = _submitted(serviceId, "ns");
        vm.prank(arbiter);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.SUBMITTED)));
        esc.resolveDispute(s, 5000, bytes32(0));
        vm.warp(T0 + 7 days + 1);
        vm.prank(arbiter);
        vm.expectRevert(abi.encodeWithSelector(E.TooLate.selector, uint64(T0 + 7 days)));
        esc.resolveDispute(pid, 5000, bytes32(0));
    }

    /// bps 0, 1, 5000, 9999, 10000 on an odd amount: toPayer = amount * bps / 10000, the remainder to payTo (I-7).
    function test_ResolveDispute_Splits() public {
        uint256 odd = 33_333;
        bytes32 oddService = _publishEscrow("odd", odd, 2, address(0), 0, 600, 120);
        uint16[5] memory bpsList = [uint16(0), 1, 5000, 9999, 10_000];
        for (uint256 k = 0; k < bpsList.length; ++k) {
            bytes32 nonce = keccak256(abi.encode("split", k));
            bytes32 pid = _submitted(oddService, nonce);
            vm.prank(payer);
            esc.dispute(pid, bytes32(0), "");
            uint256 toPayer = odd * bpsList[k] / 10_000;
            uint256 payerBefore = token.balanceOf(payer);
            uint256 payToBefore = token.balanceOf(payTo);
            vm.expectEmit(address(esc));
            emit DisputeResolved(pid, bpsList[k], toPayer, odd - toPayer, keccak256("ruling"), false);
            vm.expectEmit(address(esc));
            emit FeedbackEligible(_eIntentFor(oddService, nonce).requestId, providerAgent, payerWallet, payerAgent, pid, 4);
            vm.prank(arbiter);
            esc.resolveDispute(pid, bpsList[k], keccak256("ruling"));
            assertEq(token.balanceOf(payer) - payerBefore, toPayer);
            assertEq(token.balanceOf(payTo) - payToBefore, odd - toPayer);
            assertEq(esc.payerRefunded(pid), toPayer);
            AgentPaymentEscrow.Escrow memory e = esc.getEscrow(pid);
            assertEq(uint8(e.status), uint8(AgentPaymentEscrow.Status.RESOLVED));
            assertEq(e.payerShareBps, bpsList[k]);
        }
        assertEq(token.balanceOf(address(esc)), 0);
        // explicit rounding check: 1 bps of 33_333 = 3.3333 -> 3 to the payer, 33_330 to payTo
        assertEq(odd * 1 / 10_000, 3);
    }

    /// Fuzz: any bps and any price; the split always sums to the amount and the payer share rounds down.
    function testFuzz_ResolveDispute_Split(uint16 bps, uint96 price) public {
        bps = uint16(bound(bps, 0, 10_000));
        price = uint96(bound(price, 1, 1_000_000_000));
        token.mint(payer, price);
        bytes32 svc = _publishEscrow("fuzz", price, 2, address(0), 0, 600, 120);
        bytes32 pid = _submitted(svc, "fz");
        vm.prank(payer);
        esc.dispute(pid, bytes32(0), "");
        uint256 payerBefore = token.balanceOf(payer);
        uint256 payToBefore = token.balanceOf(payTo);
        vm.prank(arbiter);
        esc.resolveDispute(pid, bps, bytes32(0));
        uint256 toPayer = token.balanceOf(payer) - payerBefore;
        uint256 toPayTo = token.balanceOf(payTo) - payToBefore;
        assertEq(toPayer + toPayTo, price);
        assertEq(toPayer, uint256(price) * bps / 10_000);
        assertEq(esc.payerRefunded(pid), toPayer);
        assertEq(token.balanceOf(address(esc)), 0);
    }

    function test_ResolveDispute_AtDeadlineAndWhenPaused() public {
        bytes32 pid = _disputed("dl");
        vm.warp(T0 + 7 days); // == disputeDeadline: allowed
        esc.pause(); // the arbiter can always rule
        vm.prank(arbiter);
        esc.resolveDispute(pid, 10_000, bytes32(0));
        assertEq(esc.payerRefunded(pid), PRICE);
    }

    function test_ResolveDisputeTimeout() public {
        bytes32 pid = _disputed("to");
        bytes32 s = _submitted(serviceId, "to2");
        vm.warp(T0 + 7 days); // == disputeDeadline: too early
        vm.expectRevert(abi.encodeWithSelector(E.TooEarly.selector, uint64(T0 + 7 days)));
        esc.resolveDisputeTimeout(pid);
        vm.warp(T0 + 7 days + 1);
        esc.pause(); // exit: never pausable
        vm.expectEmit(address(esc));
        emit DisputeResolved(pid, 5000, PRICE / 2, PRICE / 2, bytes32(0), true);
        vm.prank(stranger);
        esc.resolveDisputeTimeout(pid);
        assertEq(esc.payerRefunded(pid), PRICE / 2);
        assertEq(esc.getEscrow(pid).payerShareBps, 5000);
        vm.expectRevert(abi.encodeWithSelector(E.InvalidState.selector, uint8(AgentPaymentEscrow.Status.SUBMITTED)));
        esc.resolveDisputeTimeout(s);
    }

    // ================================================================ terminal states are absorbing (I-6)

    function _expectAllTransitionsFail(bytes32 pid, uint8 status) internal {
        bytes memory err = abi.encodeWithSelector(E.InvalidState.selector, status);
        vm.warp(block.timestamp + 30 days);
        vm.prank(payTo);
        vm.expectRevert(err);
        esc.submitCompletion(pid, EV, "", bytes32(0));
        vm.prank(payTo);
        vm.expectRevert(err);
        esc.cancelByProvider(pid);
        vm.prank(payer);
        vm.expectRevert(err);
        esc.confirmCompletion(pid);
        vm.prank(payer);
        vm.expectRevert(err);
        esc.dispute(pid, bytes32(0), "");
        vm.expectRevert(err);
        esc.releaseAfterReview(pid);
        vm.expectRevert(err);
        esc.releaseWithValidation(pid);
        vm.expectRevert(err);
        esc.refundExpired(pid);
        vm.expectRevert(err);
        esc.resolveDisputeTimeout(pid);
        vm.prank(arbiter);
        vm.expectRevert(err);
        esc.resolveDispute(pid, 0, bytes32(0));
        assertEq(uint8(_status(pid)), status);
    }

    function test_TerminalStatesAbsorbing() public {
        bytes32 released = _submitted(serviceId, "t1");
        vm.prank(payer);
        esc.confirmCompletion(released);
        bytes32 refunded = _fund(_eIntent("t2"));
        vm.prank(payTo);
        esc.cancelByProvider(refunded);
        bytes32 resolved = _disputed("t3");
        vm.prank(arbiter);
        esc.resolveDispute(resolved, 2500, bytes32(0));
        _expectAllTransitionsFail(released, uint8(AgentPaymentEscrow.Status.RELEASED));
        _expectAllTransitionsFail(refunded, uint8(AgentPaymentEscrow.Status.REFUNDED));
        _expectAllTransitionsFail(resolved, uint8(AgentPaymentEscrow.Status.RESOLVED));
    }

    function test_PayerRefunded_ByStatus() public {
        assertEq(esc.payerRefunded(bytes32(uint256(9))), 0); // NONE
        bytes32 f = _fund(_eIntent("pr1"));
        assertEq(esc.payerRefunded(f), 0); // FUNDED
        bytes32 d = _disputed("pr2");
        assertEq(esc.payerRefunded(d), 0); // DISPUTED
    }

    // ================================================================ token failures

    /// A.4: a failing release (payTo blacklisted) reverts and leaves the escrow as it was; the consumer can still dispute
    /// and the arbiter can rule a full refund.
    function test_Release_BlacklistedPayToRevertsAndStays() public {
        bytes32 pid = _submitted(serviceId, "bl");
        token.blacklist(payTo);
        vm.prank(payer);
        vm.expectRevert("Blacklistable: account is blacklisted");
        esc.confirmCompletion(pid);
        assertEq(uint8(_status(pid)), uint8(AgentPaymentEscrow.Status.SUBMITTED));
        vm.prank(payer);
        esc.dispute(pid, bytes32(0), "");
        vm.prank(arbiter);
        esc.resolveDispute(pid, 10_000, bytes32(0)); // toPayTo == 0: nothing is sent to the blacklisted address
        assertEq(esc.payerRefunded(pid), PRICE);
    }

    // ================================================================ reentrancy (T1) via a token hook

    function test_ReentrancyViaHookToken() public {
        MockHookToken hook = new MockHookToken();
        _deployStack(hook);
        _deployEscrow();
        ChainPeTypes.PaymentIntent memory inner = _eIntent("inner");
        ChainPeTypes.PaymentIntent memory outer = _eIntent("outer");
        bytes memory innerSig = _eSig(inner);
        bytes memory outerSig = _eSig(outer);

        // funding re-entered from the token's transfer hook
        hook.setHook(address(esc), abi.encodeCall(AgentPaymentEscrow.fundWithAuthorization, (inner, innerSig)));
        vm.prank(relayer);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        esc.fundWithAuthorization(outer, outerSig);
        vm.prank(payer);
        hook.approve(address(esc), PRICE);
        vm.prank(payer);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        esc.fundWithAllowance(outer);

        // every token-moving exit, re-entered during a release
        hook.setHook(address(0), "");
        bytes32 a = _submitted(serviceId, "a");
        bytes32 b = _fund(_eIntent("b"));
        bytes[5] memory reentries = [
            abi.encodeCall(AgentPaymentEscrow.cancelByProvider, (b)),
            abi.encodeCall(AgentPaymentEscrow.refundExpired, (b)),
            abi.encodeCall(AgentPaymentEscrow.releaseAfterReview, (a)),
            abi.encodeCall(AgentPaymentEscrow.releaseWithValidation, (a)),
            abi.encodeCall(AgentPaymentEscrow.resolveDisputeTimeout, (a))
        ];
        for (uint256 k = 0; k < reentries.length; ++k) {
            hook.setHook(address(esc), reentries[k]);
            vm.prank(payer);
            vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
            esc.confirmCompletion(a);
        }
        // a non-guarded call during the transfer sees the already-written status (checks-effects-interactions)
        hook.setHook(address(esc), abi.encodeCall(AgentPaymentEscrow.dispute, (a, bytes32(0), "")));
        vm.prank(payer); // the hook runs as the token, which is not the consumer: NotConsumer first
        vm.expectRevert(abi.encodeWithSelector(E.NotConsumer.selector, address(hook)));
        esc.confirmCompletion(a);
        hook.setHook(address(esc), abi.encodeCall(AgentPaymentEscrow.submitCompletion, (b, EV, "", bytes32(0))));
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.NotProvider.selector, address(hook)));
        esc.cancelByProvider(b);
        assertEq(uint8(_status(a)), uint8(AgentPaymentEscrow.Status.SUBMITTED));
        assertEq(uint8(_status(b)), uint8(AgentPaymentEscrow.Status.FUNDED));
        hook.setHook(address(0), "");
    }

    // ================================================================ request uniqueness per (payer, payerAgentId)

    function test_T210_AttackerFundingFirstDoesNotBlockVictim() public {
        ChainPeTypes.PaymentIntent memory v = _eIntent("quoted");
        (address attacker, uint256 attackerAgent, bytes32 cheap) = _attackerSetup();
        ChainPeTypes.PaymentIntent memory a = _griefIntent(v, attacker, attackerAgent, cheap);
        vm.startPrank(attacker);
        token.approve(address(esc), 1);
        bytes32 apid = esc.fundWithAllowance(a);
        vm.stopPrank();
        assertEq(esc.paymentOf(attacker, attackerAgent, v.requestId), apid);

        bytes32 vpid = _fund(v);
        assertEq(esc.paymentOf(payer, payerAgent, v.requestId), vpid);
        assertEq(uint8(_status(vpid)), uint8(AgentPaymentEscrow.Status.FUNDED));
        // the victim's reuse with a new salt still reverts
        v.salt = keccak256("salt 2");
        _expectFundRevert(v, abi.encodeWithSelector(E.RequestAlreadyPaid.selector, payer, payerAgent, v.requestId, vpid));
    }

    function testFuzz_T210_KeyIsolation(address otherPayer, uint256 otherAgent) public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("fuzz");
        bytes32 pid = _fund(i);
        bool same = otherPayer == payer && otherAgent == payerAgent;
        assertEq(esc.paymentOf(otherPayer, otherAgent, i.requestId), same ? pid : bytes32(0));
    }

    // ================================================================ payerAgentId bound to the payer

    function test_T211_FundPayerAgentBinding() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("steal");
        i.payerAgentId = providerAgent;
        _expectFundRevert(i, abi.encodeWithSelector(E.PayerAgentMismatch.selector, payer, providerAgent));
        uint256 walletAgent = id.register(stranger, "https://w.example/agent.json");
        id.setAgentWallet(walletAgent, payer);
        i.payerAgentId = walletAgent;
        _fund(i);
        i = _eIntent("none");
        i.payerAgentId = 0;
        _fund(i);
    }

    function test_T211_EscrowPolicyContract() public {
        MockPolicyWiring wrong = new MockPolicyWiring(address(0), stranger);
        vm.expectRevert(AgentPaymentEscrow.ConfigMismatch.selector);
        esc.setPolicyContract(address(wrong));
        vm.expectRevert(AgentPaymentEscrow.ConfigMismatch.selector);
        esc.setPolicyContract(stranger);
        vm.expectRevert(AgentPaymentEscrow.ConfigMismatch.selector);
        esc.setPolicyContract(address(token));
        MockPolicyWiring pol = new MockPolicyWiring(address(0), address(esc));
        token.mint(address(pol), PRICE);
        pol.approve(address(token), address(esc), PRICE);
        ChainPeTypes.PaymentIntent memory i = _eIntent("policy");
        i.payer = address(pol);
        i.payerAgentId = providerAgent;
        bytes memory call = abi.encodeCall(AgentPaymentEscrow.fundWithAllowance, (i));
        vm.expectRevert(abi.encodeWithSelector(E.PayerAgentMismatch.selector, address(pol), providerAgent));
        pol.exec(address(esc), call);
        esc.setPolicyContract(address(pol));
        pol.exec(address(esc), call);
        vm.expectRevert(abi.encodeWithSelector(E.PolicyContractAlreadySet.selector, address(pol)));
        esc.setPolicyContract(address(pol));
    }

    // ================================================================ a pause extends the completion deadline (capped)

    function test_T212_NoPause_Unchanged() public {
        bytes32 pid = _fund(_eIntent("np"));
        uint64 d = esc.getEscrow(pid).completionDeadline;
        assertEq(esc.effectiveCompletionDeadline(pid), d);
        assertEq(esc.currentTotalPaused(), 0);
        vm.warp(d);
        vm.expectRevert(abi.encodeWithSelector(E.TooEarly.selector, d));
        esc.refundExpired(pid);
        vm.warp(d + 1);
        esc.refundExpired(pid);
    }

    /// A pause longer than the completion window: the provider can still deliver after unpause; no refund before the extended deadline.
    function test_T212_PauseLongerThanWindow_ProviderStillSubmits() public {
        bytes32 pid = _fund(_eIntent("long")); // completion window 600 s
        uint64 d = esc.getEscrow(pid).completionDeadline;
        vm.warp(block.timestamp + 100);
        esc.pause();
        vm.warp(block.timestamp + 1_000); // paused 1 000 s > the window
        assertEq(esc.effectiveCompletionDeadline(pid), d + 1_000); // includes the ongoing pause
        esc.unpause();
        assertEq(esc.totalPaused(), 1_000);
        assertGt(block.timestamp, d); // past the snapshot deadline
        vm.expectRevert(abi.encodeWithSelector(E.TooEarly.selector, d + 1_000));
        esc.refundExpired(pid);
        vm.prank(payTo);
        esc.submitCompletion(pid, keccak256("ev"), "", bytes32(0));
        assertEq(uint8(_status(pid)), uint8(AgentPaymentEscrow.Status.SUBMITTED));
    }

    function test_T212_SubmitTooLateAfterExtendedDeadline() public {
        bytes32 pid = _fund(_eIntent("late"));
        uint64 d = esc.getEscrow(pid).completionDeadline;
        esc.pause();
        vm.warp(block.timestamp + 50);
        esc.unpause();
        vm.warp(d + 51);
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(E.TooLate.selector, d + 50));
        esc.submitCompletion(pid, keccak256("ev"), "", bytes32(0));
        esc.refundExpired(pid);
    }

    function test_T212_MultiplePausesAccumulate_OnlyAfterFunding() public {
        esc.pause(); // before funding: no credit for this one
        vm.warp(block.timestamp + 5_000);
        esc.unpause();
        bytes32 pid = _fund(_eIntent("multi"));
        uint64 d = esc.getEscrow(pid).completionDeadline;
        assertEq(esc.effectiveCompletionDeadline(pid), d);
        for (uint256 k = 0; k < 2; ++k) {
            esc.pause();
            vm.warp(block.timestamp + 300);
            esc.unpause();
            vm.warp(block.timestamp + 10);
        }
        assertEq(esc.currentTotalPaused(), 5_600);
        assertEq(esc.effectiveCompletionDeadline(pid), d + 600);
    }

    /// Exits stay unpausable beyond the cap: after completionDeadline + MAX_PAUSE_CREDIT the payer is refunded even mid-pause.
    function test_T212_CreditCappedAt7Days_RefundDuringPause() public {
        bytes32 pid = _fund(_eIntent("cap"));
        uint64 d = esc.getEscrow(pid).completionDeadline;
        uint64 cap = esc.MAX_PAUSE_CREDIT();
        assertEq(cap, 7 days);
        esc.pause();
        vm.warp(d + cap);
        assertEq(esc.effectiveCompletionDeadline(pid), d + cap);
        vm.expectRevert(abi.encodeWithSelector(E.TooEarly.selector, d + cap));
        esc.refundExpired(pid);
        vm.warp(d + cap + 1);
        assertTrue(esc.paused());
        uint256 before = token.balanceOf(payer);
        esc.refundExpired(pid);
        assertEq(token.balanceOf(payer), before + PRICE);
    }

    function test_T212_EffectiveDeadline_UnknownPayment() public {
        vm.expectRevert(abi.encodeWithSelector(E.PaymentNotFound.selector, bytes32(uint256(1))));
        esc.effectiveCompletionDeadline(bytes32(uint256(1)));
    }
}
