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

/// @title ChainPePayment
/// @notice Direct-mode settlement with receipts (CONTRACT_SPECIFICATION.md §3, PAYMENT_CONTRACT.md §3–§9).
///         tUSD8 moves payer -> this contract -> payTo inside one transaction, so the contract never holds funds (I-1).
///         The EIP-3009 nonce is the intent hash: one payer signature binds every intent field.
contract ChainPePayment is EIP712, PayerAgentBinding, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable token; // tUSD8 (EIP-3009 receiveWithAuthorization)
    ServiceRegistry public immutable serviceRegistry;
    IIdentityRegistry public immutable identityRegistry;

    uint8 public constant EVIDENCE_DIRECT_CONFIRMED = 1;
    uint8 internal constant SERVICE_MODE_DIRECT = 1; // = ServiceRegistry.MODE_DIRECT

    enum ReceiptStatus {
        NONE,
        SETTLED,
        PARTIALLY_REFUNDED,
        REFUNDED
    }

    enum Outcome {
        NONE,
        SATISFIED,
        UNSATISFIED
    }

    struct Receipt {
        bytes32 requestId;
        bytes32 serviceId;
        uint256 payerAgentId;
        uint256 payeeAgentId;
        address payer;
        address payTo;
        uint256 amount;
        uint256 refunded;
        uint64 settledAt;
        ReceiptStatus status;
        Outcome consumerOutcome; // set by confirmService
        bytes32 deliveryHash; // set by recordDelivery
    }

    mapping(bytes32 => Receipt) public receipts; // paymentId => receipt
    mapping(bytes32 => bytes32) internal _paymentOfRequest; // ChainPeTypes.requestKey(payer, payerAgentId, requestId) => paymentId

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
        bytes32 indexed paymentId, uint256 indexed payeeAgentId, address indexed confirmer, Outcome outcome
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

    /// Constructor arguments disagree with the ServiceRegistry (wrong token or identity registry).
    error ConfigMismatch();
    error InvalidOutcome();
    error ZeroDeliveryHash();
    error DeliveryAlreadyRecorded();

    constructor(IERC20 token_, ServiceRegistry serviceRegistry_, IIdentityRegistry identityRegistry_)
        EIP712("ChainPe", "1")
        ChainPeAccessControl(msg.sender)
    {
        if (
            address(token_) == address(0) || serviceRegistry_.paymentToken() != address(token_)
                || address(serviceRegistry_.identityRegistry()) != address(identityRegistry_)
        ) revert ConfigMismatch();
        token = token_;
        serviceRegistry = serviceRegistry_;
        identityRegistry = identityRegistry_;
    }

    // ------------------------------------------------------------------ admin

    function _identity() internal view override returns (IIdentityRegistry) {
        return identityRegistry;
    }

    function _policyPointsHere(address policy) internal view override returns (bool) {
        if (policy.code.length == 0) return false;
        try IPolicyWiring(policy).payment() returns (address target) {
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

    // ------------------------------------------------------------------ settlement

    /// EIP-712 hash of the intent under domain {name "ChainPe", version "1", chainId, this}. = paymentId = EIP-3009 nonce.
    function hashIntent(ChainPeTypes.PaymentIntent calldata intent) public view returns (bytes32) {
        return _hashTypedDataV4(ChainPeTypes.structHash(intent));
    }

    /// Gasless: the payer signed tUSD8 ReceiveWithAuthorization(to = this, nonce = hashIntent(intent)). Anyone may submit.
    function settleWithAuthorization(ChainPeTypes.PaymentIntent calldata intent, bytes calldata tokenSignature)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 paymentId)
    {
        paymentId = _checkAndRecord(intent);
        IERC3009(address(token)).receiveWithAuthorization(
            intent.payer, address(this), intent.amount, intent.validAfter, intent.validBefore, paymentId, tokenSignature
        );
        token.safeTransfer(intent.payTo, intent.amount);
        _emitSettled(paymentId);
    }

    /// msg.sender == intent.payer, who approved this contract for `amount` (EOAs without EIP-3009, and PaymentPolicy).
    function settleWithAllowance(ChainPeTypes.PaymentIntent calldata intent)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 paymentId)
    {
        if (msg.sender != intent.payer) revert E.PayerMismatch(intent.payer, msg.sender);
        paymentId = _checkAndRecord(intent);
        token.safeTransferFrom(intent.payer, address(this), intent.amount);
        token.safeTransfer(intent.payTo, intent.amount);
        _emitSettled(paymentId);
    }

    // ------------------------------------------------------------------ after settlement

    /// Provider marks delivery (payTo or payee agent operator). Optional, once per payment.
    function recordDelivery(bytes32 paymentId, bytes32 deliveryHash, string calldata deliveryURI) external {
        Receipt storage r = _receipt(paymentId);
        if (msg.sender != r.payTo && !identityRegistry.isAuthorizedOrOwner(msg.sender, r.payeeAgentId)) {
            revert E.NotProvider(msg.sender);
        }
        if (deliveryHash == bytes32(0)) revert ZeroDeliveryHash();
        if (r.deliveryHash != bytes32(0)) revert DeliveryAlreadyRecorded();
        r.deliveryHash = deliveryHash;
        emit DeliveryRecorded(paymentId, r.payeeAgentId, deliveryHash, deliveryURI);
    }

    /// Consumer acknowledgement (payer, the payer agent's wallet, or its operator). Once per payment.
    /// Makes feedback eligible at the "direct" evidence level (1).
    function confirmService(bytes32 paymentId, Outcome outcome) external {
        Receipt storage r = _receipt(paymentId);
        uint256 payerAgentId = r.payerAgentId;
        address agentWallet = payerAgentId == 0 ? address(0) : identityRegistry.getAgentWallet(payerAgentId);
        if (
            msg.sender != r.payer && (agentWallet == address(0) || msg.sender != agentWallet)
                && (payerAgentId == 0 || !identityRegistry.isAuthorizedOrOwner(msg.sender, payerAgentId))
        ) revert E.NotConsumer(msg.sender);
        if (outcome == Outcome.NONE) revert InvalidOutcome();
        if (r.consumerOutcome != Outcome.NONE) revert E.AlreadyConfirmed();
        r.consumerOutcome = outcome;
        emit ServiceConfirmed(paymentId, r.payeeAgentId, msg.sender, outcome);
        address client = agentWallet != address(0) ? agentWallet : r.payer;
        emit FeedbackEligible(r.requestId, r.payeeAgentId, client, payerAgentId, paymentId, EVIDENCE_DIRECT_CONFIRMED);
    }

    /// Voluntary provider refund. Caller = payTo, which approved `amount` to this contract. Never pausable (an exit).
    function refund(bytes32 paymentId, uint256 amount) external nonReentrant {
        Receipt storage r = _receipt(paymentId);
        if (msg.sender != r.payTo) revert E.NotProvider(msg.sender);
        if (amount == 0) revert E.ZeroAmount();
        uint256 remaining = r.amount - r.refunded;
        if (amount > remaining) revert E.RefundExceedsPayment(remaining);
        uint256 total = r.refunded + amount;
        r.refunded = total;
        r.status = total == r.amount ? ReceiptStatus.REFUNDED : ReceiptStatus.PARTIALLY_REFUNDED;
        token.safeTransferFrom(r.payTo, r.payer, amount);
        emit PaymentRefunded(paymentId, r.payer, amount, total);
    }

    // ------------------------------------------------------------------ views

    /// The paymentId that paid `requestId` for this (payer, payerAgentId), or 0 (T-210; replaces the global paymentOfRequest).
    function paymentOf(address payer, uint256 payerAgentId, bytes32 requestId) external view returns (bytes32) {
        return _paymentOfRequest[ChainPeTypes.requestKey(payer, payerAgentId, requestId)];
    }

    function getReceipt(bytes32 paymentId) external view returns (Receipt memory) {
        return receipts[paymentId];
    }

    /// = receipts[paymentId].refunded (read by PaymentPolicy.claimRefund).
    function payerRefunded(bytes32 paymentId) external view returns (uint256) {
        return receipts[paymentId].refunded;
    }

    // ------------------------------------------------------------------ internals

    /// PAYMENT_CONTRACT.md §3 steps 1–6: checks in the documented order, then effects.
    function _checkAndRecord(ChainPeTypes.PaymentIntent calldata intent) internal returns (bytes32 paymentId) {
        // 1 mode
        if (intent.mode != ChainPeTypes.Mode.DIRECT) revert E.WrongMode();
        // 2 time window (EIP-3009 semantics: validAfter < now < validBefore)
        if (block.timestamp <= intent.validAfter) revert E.IntentNotYetValid(intent.validAfter);
        if (block.timestamp >= intent.validBefore) revert E.IntentExpired(intent.validBefore);
        if (intent.validBefore - intent.validAfter > ChainPeTypes.MAX_INTENT_LIFETIME) revert E.IntentLifetimeTooLong();
        // 3 amounts and ids
        if (intent.amount == 0) revert E.ZeroAmount();
        if (intent.payeeAgentId == 0) revert E.ZeroPayeeAgent();
        _checkPayerAgent(intent.payer, intent.payerAgentId); // T-211
        // 4 service
        _checkService(intent);
        // 5 uniqueness
        paymentId = hashIntent(intent);
        if (receipts[paymentId].status != ReceiptStatus.NONE) revert E.PaymentAlreadyExists(paymentId);
        bytes32 rkey = ChainPeTypes.requestKey(intent.payer, intent.payerAgentId, intent.requestId);
        bytes32 prior = _paymentOfRequest[rkey];
        if (prior != bytes32(0)) {
            revert E.RequestAlreadyPaid(intent.payer, intent.payerAgentId, intent.requestId, prior);
        }
        // 6 effects
        receipts[paymentId] = Receipt({
            requestId: intent.requestId,
            serviceId: intent.serviceId,
            payerAgentId: intent.payerAgentId,
            payeeAgentId: intent.payeeAgentId,
            payer: intent.payer,
            payTo: intent.payTo,
            amount: intent.amount,
            refunded: 0,
            settledAt: uint64(block.timestamp),
            status: ReceiptStatus.SETTLED,
            consumerOutcome: Outcome.NONE,
            deliveryHash: bytes32(0)
        });
        _paymentOfRequest[rkey] = paymentId;
    }

    function _checkService(ChainPeTypes.PaymentIntent calldata intent) internal view {
        ServiceRegistry.Service memory s = serviceRegistry.getService(intent.serviceId);
        if (!s.active) revert E.ServiceInactive(intent.serviceId);
        if (s.modes & SERVICE_MODE_DIRECT == 0) {
            revert E.ServiceModeNotAccepted(intent.serviceId, uint8(intent.mode));
        }
        if (s.agentId != intent.payeeAgentId) revert E.PayeeAgentMismatch(s.agentId, intent.payeeAgentId);
        if (s.payTo != intent.payTo) revert E.PayToMismatch(s.payTo, intent.payTo);
        if (s.price != intent.amount) revert E.PriceMismatch(s.price, intent.amount);
    }

    function _receipt(bytes32 paymentId) internal view returns (Receipt storage r) {
        r = receipts[paymentId];
        if (r.status == ReceiptStatus.NONE) revert E.PaymentNotFound(paymentId);
    }

    function _emitSettled(bytes32 paymentId) internal {
        Receipt storage r = receipts[paymentId];
        emit PaymentSettled(
            paymentId, r.requestId, r.serviceId, r.payerAgentId, r.payeeAgentId, r.payer, r.payTo, r.amount, msg.sender
        );
    }
}
