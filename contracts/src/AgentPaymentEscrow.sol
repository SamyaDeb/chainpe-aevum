// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ChainPeAccessControl} from "./ChainPeAccessControl.sol";
import {PayerAgentBinding, IPolicyWiring} from "./PayerAgentBinding.sol";
import {ChainPeTypes} from "./ChainPeTypes.sol";
import "./ChainPeErrors.sol" as E;
import {ServiceRegistry} from "./ServiceRegistry.sol";
import {IERC3009} from "./interfaces/IERC3009.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {IValidationRegistry} from "./interfaces/IValidationRegistry.sol";

/// @title AgentPaymentEscrow
/// @notice Escrow-mode payments with delivery verification (CONTRACT_SPECIFICATION.md §4, ESCROW_AND_PAYMENT_POLICY.md Part A).
///         Funding runs the same intent checks as ChainPePayment with mode ESCROW; tokens stay here until a release, a refund or
///         a dispute ruling. Exits (releaseAfterReview, releaseWithValidation, refundExpired, cancelByProvider, dispute,
///         resolveDispute, resolveDisputeTimeout) are never pausable.
contract AgentPaymentEscrow is EIP712, PayerAgentBinding, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant ARBITER_ROLE = keccak256("ARBITER_ROLE");
    uint32 public constant DISPUTE_RESOLUTION_WINDOW = 7 days;
    /// T-212: the most a pause can extend one escrow's completion deadline, so the pauser cannot hold a refund back for longer.
    uint64 public constant MAX_PAUSE_CREDIT = 7 days;
    uint32 public constant VALIDATION_GRACE = 600; // seconds; the consumer can still dispute during it
    uint16 public constant BPS = 10_000;
    uint16 public constant TIMEOUT_PAYER_SHARE_BPS = 5_000;

    // FeedbackEligible.evidenceLevel (REPUTATION_SYSTEM.md §3)
    uint8 public constant EVIDENCE_ESCROW_RELEASED = 2;
    uint8 public constant EVIDENCE_ESCROW_VALIDATED = 3;
    uint8 public constant EVIDENCE_ESCROW_REFUNDED_OR_RESOLVED = 4;
    // EscrowReleased.reason
    uint8 public constant RELEASE_CONFIRMED = 1;
    uint8 public constant RELEASE_REVIEW_TIMEOUT = 2;
    uint8 public constant RELEASE_VALIDATED = 3;
    // EscrowRefunded.reason
    uint8 public constant REFUND_PROVIDER_CANCEL = 1;
    uint8 public constant REFUND_COMPLETION_TIMEOUT = 2;

    uint8 internal constant SERVICE_MODE_ESCROW = 2; // = ServiceRegistry.MODE_ESCROW

    IERC20 public immutable token;
    ServiceRegistry public immutable serviceRegistry;
    IIdentityRegistry public immutable identityRegistry;
    IValidationRegistry public immutable validationRegistry;

    enum Status {
        NONE,
        FUNDED,
        SUBMITTED,
        RELEASED,
        REFUNDED,
        DISPUTED,
        RESOLVED
    }

    struct Escrow {
        bytes32 requestId;
        bytes32 serviceId;
        uint256 payerAgentId;
        uint256 payeeAgentId;
        address payer;
        address payTo;
        uint256 amount;
        Status status;
        uint64 fundedAt;
        uint64 completionDeadline; // fundedAt + service.completionWindow (snapshot)
        uint32 reviewWindow; // snapshot
        uint64 reviewDeadline; // set on submitCompletion
        uint64 disputeDeadline; // set on dispute: now + DISPUTE_RESOLUTION_WINDOW
        address requiredValidator; // snapshot
        uint8 minValidationScore; // snapshot
        bytes32 evidenceHash; // set by provider
        bytes32 validationRequestHash; // ERC-8004 ValidationRegistry requestHash, optional
        uint16 payerShareBps; // set on resolution (10_000 = full refund)
        uint64 pauseSnapshot; // T-212: totalPaused at funding (funding is never paused, so no pause is ongoing then)
    }

    /// T-212 pause accounting: seconds of finished pauses, and the start of the ongoing one (0 when unpaused).
    uint64 public totalPaused;
    uint64 public pausedAt;

    mapping(bytes32 => Escrow) internal escrows; // paymentId => escrow (read with getEscrow: an 18-field public getter is "stack too deep" without via-IR)
    mapping(bytes32 => bytes32) internal _paymentOfRequest; // ChainPeTypes.requestKey(payer, payerAgentId, requestId) => paymentId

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

    /// Constructor arguments disagree with the ServiceRegistry, or the validation registry is unset.
    error ConfigMismatch();
    /// submitCompletion with evidenceHash == 0.
    error ZeroEvidenceHash();

    constructor(
        IERC20 token_,
        ServiceRegistry serviceRegistry_,
        IIdentityRegistry identityRegistry_,
        IValidationRegistry validationRegistry_
    ) EIP712("ChainPe", "1") ChainPeAccessControl(msg.sender) {
        if (
            address(token_) == address(0) || address(validationRegistry_) == address(0)
                || serviceRegistry_.paymentToken() != address(token_)
                || address(serviceRegistry_.identityRegistry()) != address(identityRegistry_)
        ) revert ConfigMismatch();
        token = token_;
        serviceRegistry = serviceRegistry_;
        identityRegistry = identityRegistry_;
        validationRegistry = validationRegistry_;
    }

    // ------------------------------------------------------------------ admin

    function _identity() internal view override returns (IIdentityRegistry) {
        return identityRegistry;
    }

    function _policyPointsHere(address policy) internal view override returns (bool) {
        if (policy.code.length == 0) return false;
        try IPolicyWiring(policy).escrow() returns (address target) {
            return target == address(this);
        } catch {
            return false;
        }
    }

    function _revertConfigMismatch() internal pure override {
        revert ConfigMismatch();
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    /// T-212: provider steps (submitCompletion) are paused but refundExpired is not, so without a credit a pause longer than the
    /// completion window would force refunds of work the provider could not submit. Every pause second is credited (O(1)).
    function _pause() internal override {
        super._pause();
        pausedAt = uint64(block.timestamp);
    }

    function _unpause() internal override {
        totalPaused += uint64(block.timestamp) - pausedAt;
        pausedAt = 0;
        super._unpause();
    }

    // ------------------------------------------------------------------ funding

    /// EIP-712 hash of the intent under domain {name "ChainPe", version "1", chainId, this}. = paymentId = EIP-3009 nonce.
    function hashIntent(ChainPeTypes.PaymentIntent calldata intent) public view returns (bytes32) {
        return _hashTypedDataV4(ChainPeTypes.structHash(intent));
    }

    /// Gasless: the payer signed tUSD8 ReceiveWithAuthorization(to = this, nonce = hashIntent(intent)). Anyone may submit.
    function fundWithAuthorization(ChainPeTypes.PaymentIntent calldata intent, bytes calldata tokenSignature)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 paymentId)
    {
        paymentId = _checkAndRecord(intent);
        IERC3009(address(token)).receiveWithAuthorization(
            intent.payer, address(this), intent.amount, intent.validAfter, intent.validBefore, paymentId, tokenSignature
        );
        _emitFunded(paymentId);
    }

    /// msg.sender == intent.payer, who approved this contract for `amount` (EOAs without EIP-3009, and PaymentPolicy).
    function fundWithAllowance(ChainPeTypes.PaymentIntent calldata intent)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 paymentId)
    {
        if (msg.sender != intent.payer) revert E.PayerMismatch(intent.payer, msg.sender);
        paymentId = _checkAndRecord(intent);
        token.safeTransferFrom(intent.payer, address(this), intent.amount);
        _emitFunded(paymentId);
    }

    // ------------------------------------------------------------------ provider

    /// FUNDED -> SUBMITTED (provider, before completionDeadline). With a required validator, `validationRequestHash` must be
    /// keccak256(abi.encode("chainpe.validation.v1", block.chainid, paymentId, evidenceHash)).
    function submitCompletion(
        bytes32 paymentId,
        bytes32 evidenceHash,
        string calldata evidenceURI,
        bytes32 validationRequestHash
    ) external whenNotPaused {
        Escrow storage e = _escrow(paymentId);
        _onlyProvider(e);
        _requireStatus(e, Status.FUNDED);
        uint64 deadline = _effectiveCompletionDeadline(e);
        if (block.timestamp > deadline) revert E.TooLate(deadline);
        if (evidenceHash == bytes32(0)) revert ZeroEvidenceHash();
        if (
            e.requiredValidator != address(0)
                && validationRequestHash != validationRequestHashFor(paymentId, evidenceHash)
        ) revert E.ValidationNotSatisfied(validationRequestHash);
        uint64 reviewDeadline = uint64(block.timestamp) + e.reviewWindow;
        e.status = Status.SUBMITTED;
        e.evidenceHash = evidenceHash;
        e.validationRequestHash = validationRequestHash;
        e.reviewDeadline = reviewDeadline;
        emit CompletionSubmitted(
            paymentId, e.payeeAgentId, evidenceHash, evidenceURI, validationRequestHash, reviewDeadline
        );
    }

    /// FUNDED | SUBMITTED -> REFUNDED (provider gives up). Full refund to the payer. Never pausable.
    function cancelByProvider(bytes32 paymentId) external nonReentrant {
        Escrow storage e = _escrow(paymentId);
        _onlyProvider(e);
        if (e.status != Status.FUNDED && e.status != Status.SUBMITTED) revert E.InvalidState(uint8(e.status));
        _refund(paymentId, e, REFUND_PROVIDER_CANCEL);
    }

    // ------------------------------------------------------------------ consumer

    /// SUBMITTED -> RELEASED (consumer accepts, until reviewDeadline).
    function confirmCompletion(bytes32 paymentId) external nonReentrant whenNotPaused {
        Escrow storage e = _escrow(paymentId);
        _onlyConsumer(e);
        _requireStatus(e, Status.SUBMITTED);
        if (block.timestamp > e.reviewDeadline) revert E.TooLate(e.reviewDeadline);
        emit CompletionConfirmed(paymentId, msg.sender);
        _release(paymentId, e, RELEASE_CONFIRMED, EVIDENCE_ESCROW_RELEASED);
    }

    /// SUBMITTED -> DISPUTED (consumer, until reviewDeadline). Never pausable: a pause must not let releaseAfterReview
    /// pay out a job the consumer wanted to contest (I-10).
    function dispute(bytes32 paymentId, bytes32 reasonHash, string calldata reasonURI) external {
        Escrow storage e = _escrow(paymentId);
        _onlyConsumer(e);
        _requireStatus(e, Status.SUBMITTED);
        if (block.timestamp > e.reviewDeadline) revert E.TooLate(e.reviewDeadline);
        uint64 disputeDeadline = uint64(block.timestamp) + DISPUTE_RESOLUTION_WINDOW;
        e.status = Status.DISPUTED;
        e.disputeDeadline = disputeDeadline;
        emit DisputeOpened(paymentId, msg.sender, reasonHash, reasonURI, disputeDeadline);
    }

    // ------------------------------------------------------------------ keepers (permissionless, never pausable)

    /// SUBMITTED -> RELEASED once the review window passed without a dispute.
    function releaseAfterReview(bytes32 paymentId) external nonReentrant {
        Escrow storage e = _escrow(paymentId);
        _requireStatus(e, Status.SUBMITTED);
        if (block.timestamp <= e.reviewDeadline) revert E.TooEarly(e.reviewDeadline);
        _release(paymentId, e, RELEASE_REVIEW_TIMEOUT, EVIDENCE_ESCROW_RELEASED);
    }

    /// SUBMITTED -> RELEASED when the required validator answered >= minValidationScore for this job, after a short
    /// window (min(reviewWindow, VALIDATION_GRACE) from submission) in which the consumer can still dispute.
    function releaseWithValidation(bytes32 paymentId) external nonReentrant {
        Escrow storage e = _escrow(paymentId);
        _requireStatus(e, Status.SUBMITTED);
        uint64 grace = e.reviewWindow < VALIDATION_GRACE ? e.reviewWindow : VALIDATION_GRACE;
        uint64 releasableAt = e.reviewDeadline - e.reviewWindow + grace; // submittedAt + grace
        if (block.timestamp < releasableAt) revert E.TooEarly(releasableAt);
        bytes32 h = e.validationRequestHash;
        if (!_validationSatisfied(e, h)) revert E.ValidationNotSatisfied(h);
        _release(paymentId, e, RELEASE_VALIDATED, EVIDENCE_ESCROW_VALIDATED);
    }

    /// FUNDED -> REFUNDED when the provider missed the effective completion deadline (completionDeadline + pause credit, at most
    /// MAX_PAUSE_CREDIT). Full refund to the payer. Never paused (I-10).
    function refundExpired(bytes32 paymentId) external nonReentrant {
        Escrow storage e = _escrow(paymentId);
        _requireStatus(e, Status.FUNDED);
        uint64 deadline = _effectiveCompletionDeadline(e);
        if (block.timestamp <= deadline) revert E.TooEarly(deadline);
        _refund(paymentId, e, REFUND_COMPLETION_TIMEOUT);
    }

    /// DISPUTED -> RESOLVED 50/50 when the arbiter did not rule within DISPUTE_RESOLUTION_WINDOW.
    function resolveDisputeTimeout(bytes32 paymentId) external nonReentrant {
        Escrow storage e = _escrow(paymentId);
        _requireStatus(e, Status.DISPUTED);
        if (block.timestamp <= e.disputeDeadline) revert E.TooEarly(e.disputeDeadline);
        _resolve(paymentId, e, TIMEOUT_PAYER_SHARE_BPS, bytes32(0), true);
    }

    // ------------------------------------------------------------------ arbiter

    /// DISPUTED -> RESOLVED: toPayer = amount * payerShareBps / 10000, the rest (incl. rounding) to payTo. Never pausable.
    function resolveDispute(bytes32 paymentId, uint16 payerShareBps, bytes32 rulingHash) external nonReentrant {
        if (!hasRole(ARBITER_ROLE, msg.sender)) revert E.ArbiterOnly();
        Escrow storage e = _escrow(paymentId);
        _requireStatus(e, Status.DISPUTED);
        if (block.timestamp > e.disputeDeadline) revert E.TooLate(e.disputeDeadline);
        if (payerShareBps > BPS) revert E.InvalidBps(payerShareBps);
        _resolve(paymentId, e, payerShareBps, rulingHash, false);
    }

    // ------------------------------------------------------------------ views

    /// The paymentId that paid `requestId` for this (payer, payerAgentId), or 0 (T-210; replaces the global paymentOfRequest).
    function paymentOf(address payer, uint256 payerAgentId, bytes32 requestId) external view returns (bytes32) {
        return _paymentOfRequest[ChainPeTypes.requestKey(payer, payerAgentId, requestId)];
    }

    /// Seconds paused since deployment, including an ongoing pause.
    function currentTotalPaused() public view returns (uint64) {
        return totalPaused + (paused() ? uint64(block.timestamp) - pausedAt : 0);
    }

    /// completionDeadline + the pause time since funding, capped at MAX_PAUSE_CREDIT (T-212). Used by submitCompletion and refundExpired.
    function effectiveCompletionDeadline(bytes32 paymentId) external view returns (uint64) {
        return _effectiveCompletionDeadline(_escrow(paymentId));
    }

    function getEscrow(bytes32 paymentId) external view returns (Escrow memory) {
        return escrows[paymentId];
    }

    /// REFUNDED: amount; RESOLVED: amount * payerShareBps / 10000; else 0 (read by PaymentPolicy.claimRefund).
    function payerRefunded(bytes32 paymentId) external view returns (uint256) {
        Escrow storage e = escrows[paymentId];
        if (e.status == Status.REFUNDED) return e.amount;
        if (e.status == Status.RESOLVED) return e.amount * e.payerShareBps / BPS;
        return 0;
    }

    /// The ValidationRegistry requestHash a provider must use when the service requires a validator (VALIDATION_SYSTEM.md §3).
    function validationRequestHashFor(bytes32 paymentId, bytes32 evidenceHash) public view returns (bytes32) {
        return keccak256(abi.encode("chainpe.validation.v1", block.chainid, paymentId, evidenceHash));
    }

    // ------------------------------------------------------------------ internals

    /// PAYMENT_CONTRACT.md §3 steps 1–6 with mode ESCROW, then the escrow record with the service snapshot (A.2).
    function _checkAndRecord(ChainPeTypes.PaymentIntent calldata intent) internal returns (bytes32 paymentId) {
        // 1 mode
        if (intent.mode != ChainPeTypes.Mode.ESCROW) revert E.WrongMode();
        // 2 time window (EIP-3009 semantics: validAfter < now < validBefore)
        if (block.timestamp <= intent.validAfter) revert E.IntentNotYetValid(intent.validAfter);
        if (block.timestamp >= intent.validBefore) revert E.IntentExpired(intent.validBefore);
        if (intent.validBefore - intent.validAfter > ChainPeTypes.MAX_INTENT_LIFETIME) revert E.IntentLifetimeTooLong();
        // 3 amounts and ids
        if (intent.amount == 0) revert E.ZeroAmount();
        if (intent.payeeAgentId == 0) revert E.ZeroPayeeAgent();
        _checkPayerAgent(intent.payer, intent.payerAgentId); // T-211
        // 4 service
        ServiceRegistry.Service memory s = serviceRegistry.getService(intent.serviceId);
        if (!s.active) revert E.ServiceInactive(intent.serviceId);
        if (s.modes & SERVICE_MODE_ESCROW == 0) revert E.ServiceModeNotAccepted(intent.serviceId, uint8(intent.mode));
        if (s.agentId != intent.payeeAgentId) revert E.PayeeAgentMismatch(s.agentId, intent.payeeAgentId);
        if (s.payTo != intent.payTo) revert E.PayToMismatch(s.payTo, intent.payTo);
        if (s.price != intent.amount) revert E.PriceMismatch(s.price, intent.amount);
        // 5 uniqueness
        paymentId = hashIntent(intent);
        if (escrows[paymentId].status != Status.NONE) revert E.PaymentAlreadyExists(paymentId);
        bytes32 rkey = ChainPeTypes.requestKey(intent.payer, intent.payerAgentId, intent.requestId);
        bytes32 prior = _paymentOfRequest[rkey];
        if (prior != bytes32(0)) {
            revert E.RequestAlreadyPaid(intent.payer, intent.payerAgentId, intent.requestId, prior);
        }
        // 6 effects (snapshot of the service terms)
        escrows[paymentId] = Escrow({
            requestId: intent.requestId,
            serviceId: intent.serviceId,
            payerAgentId: intent.payerAgentId,
            payeeAgentId: intent.payeeAgentId,
            payer: intent.payer,
            payTo: intent.payTo,
            amount: intent.amount,
            status: Status.FUNDED,
            fundedAt: uint64(block.timestamp),
            completionDeadline: uint64(block.timestamp) + s.completionWindow,
            reviewWindow: s.reviewWindow,
            reviewDeadline: 0,
            disputeDeadline: 0,
            requiredValidator: s.requiredValidator,
            minValidationScore: s.minValidationScore,
            evidenceHash: bytes32(0),
            validationRequestHash: bytes32(0),
            payerShareBps: 0,
            pauseSnapshot: totalPaused
        });
        _paymentOfRequest[rkey] = paymentId;
    }

    /// The four validation checks (A.4) plus responseHash != 0: upstream returns a record with response 0 and responseHash 0
    /// between request and response (ERC8004_INTEGRATION.md §7, D-3). An unknown requestHash reverts upstream (D-4): caught.
    function _validationSatisfied(Escrow storage e, bytes32 h) internal view returns (bool) {
        if (e.requiredValidator == address(0)) return false;
        try validationRegistry.getValidationStatus(h) returns (
            address validator, uint256 agentId, uint8 response, bytes32 responseHash, string memory, uint256 lastUpdate
        ) {
            return validator == e.requiredValidator && agentId == e.payeeAgentId && response >= e.minValidationScore
                && lastUpdate >= e.fundedAt && responseHash != bytes32(0);
        } catch {
            return false;
        }
    }

    function _release(bytes32 paymentId, Escrow storage e, uint8 reason, uint8 evidenceLevel) internal {
        e.status = Status.RELEASED;
        token.safeTransfer(e.payTo, e.amount);
        emit EscrowReleased(paymentId, e.payTo, e.amount, reason);
        _feedbackEligible(paymentId, e, evidenceLevel);
    }

    function _refund(bytes32 paymentId, Escrow storage e, uint8 reason) internal {
        e.status = Status.REFUNDED;
        token.safeTransfer(e.payer, e.amount);
        emit EscrowRefunded(paymentId, e.payer, e.amount, reason);
        _feedbackEligible(paymentId, e, EVIDENCE_ESCROW_REFUNDED_OR_RESOLVED);
    }

    function _resolve(bytes32 paymentId, Escrow storage e, uint16 bps, bytes32 rulingHash, bool byTimeout) internal {
        uint256 toPayer = e.amount * bps / BPS;
        uint256 toPayTo = e.amount - toPayer; // the rounding remainder goes to payTo (I-7: toPayer + toPayTo == amount)
        e.status = Status.RESOLVED;
        e.payerShareBps = bps;
        if (toPayer != 0) token.safeTransfer(e.payer, toPayer);
        if (toPayTo != 0) token.safeTransfer(e.payTo, toPayTo);
        emit DisputeResolved(paymentId, bps, toPayer, toPayTo, rulingHash, byTimeout);
        _feedbackEligible(paymentId, e, EVIDENCE_ESCROW_REFUNDED_OR_RESOLVED);
    }

    /// client = the payer agent's wallet if set, else the payer (REPUTATION_SYSTEM.md §3).
    function _feedbackEligible(bytes32 paymentId, Escrow storage e, uint8 evidenceLevel) internal {
        uint256 payerAgentId = e.payerAgentId;
        address wallet = payerAgentId == 0 ? address(0) : identityRegistry.getAgentWallet(payerAgentId);
        address client = wallet != address(0) ? wallet : e.payer;
        emit FeedbackEligible(e.requestId, e.payeeAgentId, client, payerAgentId, paymentId, evidenceLevel);
    }

    /// Consumer: payer, the payer agent's wallet, or its owner/operator (A.3). The payer check short-circuits, so a payer
    /// with an unknown payerAgentId is never blocked by the upstream registry's ERC721NonexistentToken revert.
    function _onlyConsumer(Escrow storage e) internal view {
        if (msg.sender == e.payer) return;
        uint256 payerAgentId = e.payerAgentId;
        if (
            payerAgentId == 0
                || (
                    msg.sender != identityRegistry.getAgentWallet(payerAgentId)
                        && !identityRegistry.isAuthorizedOrOwner(msg.sender, payerAgentId)
                )
        ) revert E.NotConsumer(msg.sender);
    }

    /// Provider: payTo or the payee agent's owner/operator (A.3).
    function _onlyProvider(Escrow storage e) internal view {
        if (msg.sender != e.payTo && !identityRegistry.isAuthorizedOrOwner(msg.sender, e.payeeAgentId)) {
            revert E.NotProvider(msg.sender);
        }
    }

    function _requireStatus(Escrow storage e, Status expected) internal view {
        if (e.status != expected) revert E.InvalidState(uint8(e.status));
    }

    function _effectiveCompletionDeadline(Escrow storage e) internal view returns (uint64) {
        uint64 credit = currentTotalPaused() - e.pauseSnapshot;
        if (credit > MAX_PAUSE_CREDIT) credit = MAX_PAUSE_CREDIT;
        return e.completionDeadline + credit;
    }

    function _escrow(bytes32 paymentId) internal view returns (Escrow storage e) {
        e = escrows[paymentId];
        if (e.status == Status.NONE) revert E.PaymentNotFound(paymentId);
    }

    function _emitFunded(bytes32 paymentId) internal {
        Escrow storage e = escrows[paymentId];
        emit EscrowFunded(
            paymentId,
            e.requestId,
            e.serviceId,
            e.payerAgentId,
            e.payeeAgentId,
            e.payer,
            e.payTo,
            e.amount,
            e.completionDeadline,
            msg.sender
        );
    }
}
