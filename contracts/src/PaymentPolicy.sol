// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AgentPaymentEscrow} from "./AgentPaymentEscrow.sol";
import {ChainPeAccessControl} from "./ChainPeAccessControl.sol";
import {ChainPePayment} from "./ChainPePayment.sol";
import {ChainPeTypes} from "./ChainPeTypes.sol";
import "./ChainPeErrors.sol" as E;
import {ServiceRegistry} from "./ServiceRegistry.sol";
import {TrustScoreRegistry} from "./TrustScoreRegistry.sol";
import {IERC3009} from "./interfaces/IERC3009.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";

/// The view both targets expose for refunds that reached the payer (PaymentPolicy.claimRefund).
interface IPayerRefunded {
    function payerRefunded(bytes32 paymentId) external view returns (uint256);
}

/// @title PaymentPolicy
/// @notice Agent spending vault (CONTRACT_SPECIFICATION.md §5, ESCROW_AND_PAYMENT_POLICY.md Part B). An owner deposits tUSD8 and
///         creates sessions: a session key bound to one ERC-8004 payer agent, with on-chain limits. The session key signs an EIP-712
///         `Spend` over a payment intent; anyone (the relayer) submits `pay`, which pays only through ChainPePayment (DIRECT) or
///         AgentPaymentEscrow (ESCROW) with this contract as `intent.payer`. Every limit is enforced here: the backend, relayer and
///         trust engine can only block, never authorize. Exits (withdraw, claimRefund, disputeEscrow, revokeSession) are never
///         pausable or freezable (I-10). There is no admin function that moves user funds.
/// @dev Checks run in the order of ESCROW_AND_PAYMENT_POLICY.md B.3. They are written once (_checkSession, _checkLimits) and return
///      the ABI-encoded custom error of the first failure, so `pay` reverts with it and `previewPay` returns its selector:
///      the two can never disagree about the order.
contract PaymentPolicy is EIP712, ChainPeAccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_ALLOWLIST_BATCH = 50;
    uint128 public constant NO_APPROVAL = type(uint128).max;
    uint64 public constant MAX_SESSION_LIFETIME = 365 days;
    uint8 public constant MAX_SCORE = 100;

    uint8 public constant ACTION_CONFIRM_ESCROW = 1;
    uint8 public constant ACTION_DISPUTE_ESCROW = 2;
    uint8 public constant ACTION_CONFIRM_DIRECT = 3;

    bytes32 public constant SPEND_TYPEHASH =
        keccak256("Spend(address sessionKey,bytes32 intentHash,address target,uint256 deadline)");
    bytes32 public constant APPROVAL_TYPEHASH =
        keccak256("OwnerApproval(address owner,address sessionKey,bytes32 intentHash,uint256 deadline)");
    bytes32 public constant CONSUMER_ACTION_TYPEHASH = keccak256(
        "ConsumerAction(address sessionKey,bytes32 paymentId,uint8 action,bytes32 dataHash,uint256 deadline)"
    );

    IERC20 public immutable token;
    ChainPePayment public immutable payment;
    AgentPaymentEscrow public immutable escrow;
    ServiceRegistry public immutable serviceRegistry;
    TrustScoreRegistry public immutable trustRegistry;
    IIdentityRegistry public immutable identityRegistry;

    struct SessionConfig {
        uint256 agentId; // payer agent; owner must be isAuthorizedOrOwner of it
        uint128 maxPerTx; // > 0
        uint128 dailyCap; // > 0
        uint128 totalCap; // >= maxPerTx
        uint128 approvalThreshold; // amount > threshold needs owner co-signature; NO_APPROVAL = never
        uint64 validAfter;
        uint64 expiry; // > now, <= now + 365 days, > validAfter
        uint8 minTrustScore; // 0 = trust gate off; 1..100
        uint8 minConfidence; // 0..100 (only with the gate on)
        uint32 maxScoreAge; // seconds; required > 0 when minTrustScore > 0
        uint32 blockedRiskFlags; // bitmask (only with the gate on)
        uint8 fullTrustScore; // gate on: minTrustScore..100; payee score below it -> reduced tier
        uint128 reducedMaxPerTx; // reduced tier: amount <= this AND mode ESCROW; <= maxPerTx
        uint8 approvalBelowScore; // payee score < this: owner approval at any amount (0 = off)
        uint8 approvalBelowConfidence; // payee confidence < this: owner approval at any amount (0 = off)
        bool recipientAllowlistOnly;
        bool categoryAllowlistOnly;
        bool escrowOnly; // session may only pay in ESCROW mode
    }

    struct Session {
        address owner;
        SessionConfig cfg;
        uint128 spentTotal;
        bool active;
    }

    struct SpendRecord {
        address owner;
        address sessionKey;
        address target;
        uint128 amount;
        uint128 refundCredited;
    }

    mapping(address => uint256) public balanceOf; // owner => tUSD8 held
    mapping(address => bool) public frozen; // owner => all sessions frozen
    mapping(address => Session) public sessions; // sessionKey => session
    mapping(address => mapping(uint256 => uint128)) public dailySpent; // sessionKey => day => spent
    mapping(address => mapping(uint256 => bool)) public recipientAllowed; // sessionKey => payeeAgentId => ok
    mapping(address => mapping(bytes32 => bool)) public categoryAllowed; // sessionKey => category => ok
    mapping(bytes32 => bool) public intentUsed; // intentHash (target domain) => used
    mapping(bytes32 => SpendRecord) public spends; // paymentId => the spend this vault made

    event Deposited(address indexed owner, address indexed from, uint256 amount);
    event Withdrawn(address indexed owner, uint256 amount);
    event SessionCreated(address indexed owner, address indexed sessionKey, uint256 indexed agentId, SessionConfig cfg);
    event SessionUpdated(address indexed owner, address indexed sessionKey, SessionConfig cfg);
    event SessionRevoked(address indexed owner, address indexed sessionKey);
    event RecipientsSet(address indexed sessionKey, uint256[] agentIds, bool allowed);
    event CategoriesSet(address indexed sessionKey, bytes32[] categories, bool allowed);
    event Frozen(address indexed owner, bool frozen);
    event PolicySpend(
        address indexed owner,
        address indexed sessionKey,
        bytes32 indexed paymentId,
        address target,
        uint256 payeeAgentId,
        uint256 amount,
        bool ownerApproved
    );
    event RefundCredited(bytes32 indexed paymentId, address indexed owner, uint256 amount, uint256 totalCredited);
    event ConsumerActionRelayed(bytes32 indexed paymentId, address indexed sessionKey, uint8 action);

    error OwnerFrozen();
    error SessionExists();
    error SessionNotFound();
    error SessionInactive();
    error SessionNotYetValid();
    error SessionExpired();
    error AuthDeadlinePassed();
    error InvalidSessionConfig(bytes32 field);
    error NotSessionOwner();
    error NotAgentOperator(uint256 agentId);
    error AgentMismatch(uint256 expected, uint256 actual);
    error PayerNotPolicy();
    error EscrowRequired();
    error InvalidTarget();
    error OverPerTxCap();
    error OverDailyCap();
    error OverTotalCap();
    error InsufficientBalance();
    error RecipientNotAllowed(uint256 agentId);
    error CategoryNotAllowed(bytes32 category);
    error TrustScoreMissing(uint256 agentId);
    error TrustScoreStale(uint256 agentId, uint64 computedAt);
    error TrustScoreTooLow(uint256 agentId, uint8 score, uint8 minimum);
    error TrustConfidenceTooLow(uint256 agentId, uint8 confidence, uint8 minimum);
    error RiskFlagBlocked(uint256 agentId, uint32 flags);
    error OverReducedTrustCap(uint256 agentId, uint8 score);
    error ReducedTrustRequiresEscrow(uint256 agentId, uint8 score);
    error BadSessionSignature();
    error OwnerApprovalRequired();
    error BadOwnerSignature();
    error IntentAlreadyUsed();
    error UnknownSpend(bytes32 paymentId);
    error NothingToClaim();
    // implementation additions (T-071, CONTRACT_SPECIFICATION.md §5 "Additions")
    error ConfigMismatch();
    error BatchTooLarge();

    /// What the checks of one `pay` learned, for the effects that follow them.
    struct Ctx {
        address owner;
        address target;
        bytes32 intentHash;
        uint256 day;
        bool needApproval;
    }

    constructor(
        IERC20 token_,
        ChainPePayment payment_,
        AgentPaymentEscrow escrow_,
        ServiceRegistry serviceRegistry_,
        TrustScoreRegistry trustRegistry_,
        IIdentityRegistry identityRegistry_
    ) EIP712("ChainPePaymentPolicy", "1") ChainPeAccessControl(msg.sender) {
        // the targets' own constructors tie their token and identity to their ServiceRegistry, so checking the registry wiring
        // and that both targets use this registry covers every argument
        if (
            address(token_) == address(0) || address(trustRegistry_) == address(0)
                || serviceRegistry_.paymentToken() != address(token_)
                || address(serviceRegistry_.identityRegistry()) != address(identityRegistry_)
                || address(payment_.serviceRegistry()) != address(serviceRegistry_)
                || address(escrow_.serviceRegistry()) != address(serviceRegistry_)
        ) revert ConfigMismatch();
        token = token_;
        payment = payment_;
        escrow = escrow_;
        serviceRegistry = serviceRegistry_;
        trustRegistry = trustRegistry_;
        identityRegistry = identityRegistry_;
    }

    // ------------------------------------------------------------------ admin

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    // ------------------------------------------------------------------ funding (owner)

    /// Credits msg.sender. Approve this contract for `amount` first.
    function deposit(uint256 amount) external nonReentrant whenNotPaused {
        if (amount == 0) revert E.ZeroAmount();
        balanceOf[msg.sender] += amount;
        emit Deposited(msg.sender, msg.sender, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// Gasless deposit: `from` signed tUSD8 ReceiveWithAuthorization(to = this). Anyone (the relayer) submits; `from` is credited.
    function depositWithAuthorization(
        address from,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata sig
    ) external nonReentrant whenNotPaused {
        if (amount == 0) revert E.ZeroAmount();
        balanceOf[from] += amount;
        emit Deposited(from, msg.sender, amount);
        IERC3009(address(token))
            .receiveWithAuthorization(from, address(this), amount, validAfter, validBefore, nonce, sig);
    }

    /// The owner's own balance, any time: never pausable, never freezable.
    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert E.ZeroAmount();
        uint256 bal = balanceOf[msg.sender];
        if (amount > bal) revert InsufficientBalance();
        balanceOf[msg.sender] = bal - amount;
        emit Withdrawn(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    // ------------------------------------------------------------------ session management (owner)

    function createSession(address sessionKey, SessionConfig calldata cfg) external whenNotPaused {
        if (sessionKey == address(0)) revert InvalidSessionConfig("sessionKey");
        if (sessions[sessionKey].owner != address(0)) revert SessionExists();
        if (!identityRegistry.isAuthorizedOrOwner(msg.sender, cfg.agentId)) revert NotAgentOperator(cfg.agentId);
        _validateConfig(cfg);
        Session storage s = sessions[sessionKey];
        s.owner = msg.sender;
        s.cfg = cfg;
        s.active = true;
        emit SessionCreated(msg.sender, sessionKey, cfg.agentId, cfg);
    }

    /// New limits for a live session. spentTotal and the day's spend are kept; the agentId cannot change. Not pausable
    /// (an owner may tighten limits during an incident).
    function updateSession(address sessionKey, SessionConfig calldata cfg) external {
        Session storage s = _ownedSession(sessionKey);
        if (!s.active) revert SessionInactive();
        if (cfg.agentId != s.cfg.agentId) revert InvalidSessionConfig("agentId");
        if (!identityRegistry.isAuthorizedOrOwner(msg.sender, cfg.agentId)) revert NotAgentOperator(cfg.agentId);
        _validateConfig(cfg);
        s.cfg = cfg;
        emit SessionUpdated(msg.sender, sessionKey, cfg);
    }

    /// Instant and permanent (a new session needs a new key). Not pausable, not freezable.
    function revokeSession(address sessionKey) external {
        Session storage s = _ownedSession(sessionKey);
        s.active = false;
        emit SessionRevoked(msg.sender, sessionKey);
    }

    function setRecipients(address sessionKey, uint256[] calldata agentIds, bool allowed) external {
        _ownedSession(sessionKey);
        uint256 n = agentIds.length;
        if (n > MAX_ALLOWLIST_BATCH) revert BatchTooLarge();
        for (uint256 i = 0; i < n; ++i) {
            recipientAllowed[sessionKey][agentIds[i]] = allowed;
        }
        emit RecipientsSet(sessionKey, agentIds, allowed);
    }

    function setCategories(address sessionKey, bytes32[] calldata categories, bool allowed) external {
        _ownedSession(sessionKey);
        uint256 n = categories.length;
        if (n > MAX_ALLOWLIST_BATCH) revert BatchTooLarge();
        for (uint256 i = 0; i < n; ++i) {
            categoryAllowed[sessionKey][categories[i]] = allowed;
        }
        emit CategoriesSet(sessionKey, categories, allowed);
    }

    /// Owner emergency stop: every session of msg.sender stops paying and confirming. Withdraw, claimRefund and disputes still work.
    function freeze() external {
        frozen[msg.sender] = true;
        emit Frozen(msg.sender, true);
    }

    function unfreeze() external {
        frozen[msg.sender] = false;
        emit Frozen(msg.sender, false);
    }

    // ------------------------------------------------------------------ spending

    /// B.3: session checks, the session's Spend signature, limit/allowlist/trust checks, the owner's approval when needed; then
    /// effects; then an exact-amount allowance to the target, the target's settle/fund (which re-checks service, payTo, price and
    /// requestId), and the allowance back to 0.
    function pay(
        ChainPeTypes.PaymentIntent calldata intent,
        address sessionKey,
        uint256 deadline,
        bytes calldata sessionSig,
        bytes calldata ownerSig
    ) external nonReentrant whenNotPaused returns (bytes32 paymentId) {
        Ctx memory c = _authorize(intent, sessionKey, deadline, sessionSig, ownerSig);
        paymentId = _execute(intent, sessionKey, c);
    }

    // ------------------------------------------------------------------ refunds of vault payments

    /// Credits the spend's owner with what the target refunded to this vault and was not credited yet. Permissionless, never
    /// pausable or freezable (an exit). Each refunded unit is credited exactly once.
    function claimRefund(bytes32 paymentId) external nonReentrant returns (uint256 credited) {
        SpendRecord storage r = spends[paymentId];
        if (r.owner == address(0)) revert UnknownSpend(paymentId);
        uint256 refunded = IPayerRefunded(r.target).payerRefunded(paymentId);
        uint256 already = r.refundCredited;
        if (refunded <= already) revert NothingToClaim();
        credited = refunded - already;
        // casting to 'uint128' is safe because both targets refund at most the paid amount (r.amount, a uint128)
        // forge-lint: disable-next-line(unsafe-typecast)
        r.refundCredited = uint128(refunded);
        balanceOf[r.owner] += credited;
        emit RefundCredited(paymentId, r.owner, credited, refunded);
    }

    // ------------------------------------------------------------------ consumer actions on vault payments

    /// The paying session key confirms an escrow job (escrow.confirmCompletion). Needs a live session, an unfrozen owner, no pause.
    function confirmEscrow(bytes32 paymentId, uint256 deadline, bytes calldata sessionSig)
        external
        nonReentrant
        whenNotPaused
    {
        SpendRecord storage r = _consumerSpend(paymentId, address(escrow), deadline);
        _checkConsumerSig(r.sessionKey, paymentId, ACTION_CONFIRM_ESCROW, bytes32(0), deadline, sessionSig);
        _requireLiveSession(r.sessionKey, r.owner);
        emit ConsumerActionRelayed(paymentId, r.sessionKey, ACTION_CONFIRM_ESCROW);
        escrow.confirmCompletion(paymentId);
    }

    /// The paying session key disputes an escrow job (escrow.dispute). A valid signature is enough: it works after revoke,
    /// expiry and freeze, and while paused, because a dispute can only protect the owner.
    function disputeEscrow(
        bytes32 paymentId,
        bytes32 reasonHash,
        string calldata reasonURI,
        uint256 deadline,
        bytes calldata sessionSig
    ) external nonReentrant {
        SpendRecord storage r = _consumerSpend(paymentId, address(escrow), deadline);
        bytes32 dataHash = keccak256(abi.encode(reasonHash, keccak256(bytes(reasonURI))));
        _checkConsumerSig(r.sessionKey, paymentId, ACTION_DISPUTE_ESCROW, dataHash, deadline, sessionSig);
        emit ConsumerActionRelayed(paymentId, r.sessionKey, ACTION_DISPUTE_ESCROW);
        escrow.dispute(paymentId, reasonHash, reasonURI);
    }

    /// The paying session key acknowledges a direct payment (payment.confirmService). Same rules as confirmEscrow.
    function confirmDirect(
        bytes32 paymentId,
        ChainPePayment.Outcome outcome,
        uint256 deadline,
        bytes calldata sessionSig
    ) external nonReentrant whenNotPaused {
        SpendRecord storage r = _consumerSpend(paymentId, address(payment), deadline);
        _checkConsumerSig(
            r.sessionKey, paymentId, ACTION_CONFIRM_DIRECT, bytes32(uint256(outcome)), deadline, sessionSig
        );
        _requireLiveSession(r.sessionKey, r.owner);
        emit ConsumerActionRelayed(paymentId, r.sessionKey, ACTION_CONFIRM_DIRECT);
        payment.confirmService(paymentId, outcome);
    }

    // ------------------------------------------------------------------ views

    /// The checks of `pay` without signatures and without the Spend deadline. Returns (false, selector) on the first failure.
    /// On success it returns (true, 0), or (true, OwnerApprovalRequired.selector) when `pay` will need the owner's approval.
    function previewPay(ChainPeTypes.PaymentIntent calldata intent, address sessionKey)
        external
        view
        returns (bool ok, bytes4 reason)
    {
        (bytes memory err, Ctx memory c) = _checkSession(intent, sessionKey, false, 0);
        if (err.length == 0) err = _checkLimits(intent, sessionKey, c);
        if (err.length != 0) return (false, bytes4(err));
        return (true, c.needApproval ? OwnerApprovalRequired.selector : bytes4(0));
    }

    function getSession(address sessionKey) external view returns (Session memory) {
        return sessions[sessionKey];
    }

    /// What the session may still spend today (UTC day), ignoring the owner's balance. 0 for unknown sessions.
    function dailyRemaining(address sessionKey) external view returns (uint128) {
        uint128 cap = sessions[sessionKey].cfg.dailyCap;
        uint128 spent = dailySpent[sessionKey][block.timestamp / 1 days];
        return spent >= cap ? 0 : cap - spent;
    }

    function totalRemaining(address sessionKey) external view returns (uint128) {
        Session storage s = sessions[sessionKey];
        return s.spentTotal >= s.cfg.totalCap ? 0 : s.cfg.totalCap - s.spentTotal;
    }

    function hashSpend(address sessionKey, bytes32 intentHash, address target, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(SPEND_TYPEHASH, sessionKey, intentHash, target, deadline)));
    }

    function hashOwnerApproval(address owner, address sessionKey, bytes32 intentHash, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(APPROVAL_TYPEHASH, owner, sessionKey, intentHash, deadline)));
    }

    function hashConsumerAction(address sessionKey, bytes32 paymentId, uint8 action, bytes32 dataHash, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(CONSUMER_ACTION_TYPEHASH, sessionKey, paymentId, action, dataHash, deadline))
        );
    }

    // ------------------------------------------------------------------ internals: pay

    /// All checks of `pay`, in B.3 order, including both signatures.
    function _authorize(
        ChainPeTypes.PaymentIntent calldata intent,
        address sessionKey,
        uint256 deadline,
        bytes calldata sessionSig,
        bytes calldata ownerSig
    ) internal view returns (Ctx memory c) {
        bytes memory err;
        (err, c) = _checkSession(intent, sessionKey, true, deadline);
        _bubble(err);
        bytes32 spendDigest = hashSpend(sessionKey, c.intentHash, c.target, deadline);
        if (!SignatureChecker.isValidSignatureNow(sessionKey, spendDigest, sessionSig)) revert BadSessionSignature();
        _bubble(_checkLimits(intent, sessionKey, c));
        if (c.needApproval) {
            if (ownerSig.length == 0) revert OwnerApprovalRequired();
            bytes32 approvalDigest = hashOwnerApproval(c.owner, sessionKey, c.intentHash, deadline);
            if (!SignatureChecker.isValidSignatureNow(c.owner, approvalDigest, ownerSig)) revert BadOwnerSignature();
        }
    }

    /// Effects, then the target call with an exact allowance that is reset to 0 afterwards.
    function _execute(ChainPeTypes.PaymentIntent calldata intent, address sessionKey, Ctx memory c)
        internal
        returns (bytes32 paymentId)
    {
        // casting to 'uint128' is safe because amount <= maxPerTx (a uint128) was checked in _checkLimits
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 amount = uint128(intent.amount);
        intentUsed[c.intentHash] = true;
        dailySpent[sessionKey][c.day] += amount;
        sessions[sessionKey].spentTotal += amount;
        balanceOf[c.owner] -= amount;
        spends[c.intentHash] =
            SpendRecord({owner: c.owner, sessionKey: sessionKey, target: c.target, amount: amount, refundCredited: 0});

        token.forceApprove(c.target, amount);
        paymentId = intent.mode == ChainPeTypes.Mode.ESCROW
            ? escrow.fundWithAllowance(intent)
            : payment.settleWithAllowance(intent);
        token.forceApprove(c.target, 0);
        if (paymentId != c.intentHash) revert InvalidTarget();
        emit PolicySpend(c.owner, sessionKey, paymentId, c.target, intent.payeeAgentId, amount, c.needApproval);
    }

    // ------------------------------------------------------------------ internals: pay checks (B.3 order)

    /// B.3 up to the signature: session, owner freeze, validity, deadline (pay only), payer, agent, escrowOnly, the intent's time
    /// window, the target-domain intent hash and its single use.
    function _checkSession(
        ChainPeTypes.PaymentIntent calldata intent,
        address sessionKey,
        bool checkDeadline,
        uint256 deadline
    ) internal view returns (bytes memory err, Ctx memory c) {
        Session storage s = sessions[sessionKey];
        c.owner = s.owner;
        if (c.owner == address(0)) return (abi.encodeWithSelector(SessionNotFound.selector), c);
        if (frozen[c.owner]) return (abi.encodeWithSelector(OwnerFrozen.selector), c);
        err = _sessionLiveError(s);
        if (err.length != 0) return (err, c);
        if (checkDeadline && block.timestamp > deadline) {
            return (abi.encodeWithSelector(AuthDeadlinePassed.selector), c);
        }
        if (intent.payer != address(this)) return (abi.encodeWithSelector(PayerNotPolicy.selector), c);
        if (intent.payerAgentId != s.cfg.agentId) {
            return (abi.encodeWithSelector(AgentMismatch.selector, s.cfg.agentId, intent.payerAgentId), c);
        }
        bool isEscrow = intent.mode == ChainPeTypes.Mode.ESCROW;
        if (s.cfg.escrowOnly && !isEscrow) return (abi.encodeWithSelector(EscrowRequired.selector), c);
        // same window semantics as the targets (EIP-3009: validAfter < now < validBefore)
        if (block.timestamp <= intent.validAfter) {
            return (abi.encodeWithSelector(E.IntentNotYetValid.selector, intent.validAfter), c);
        }
        if (block.timestamp >= intent.validBefore) {
            return (abi.encodeWithSelector(E.IntentExpired.selector, intent.validBefore), c);
        }
        c.target = isEscrow ? address(escrow) : address(payment);
        c.intentHash = isEscrow ? escrow.hashIntent(intent) : payment.hashIntent(intent);
        if (intentUsed[c.intentHash]) return (abi.encodeWithSelector(IntentAlreadyUsed.selector), c);
        c.day = block.timestamp / 1 days;
    }

    /// B.3 after the signature: amounts, allowlists, trust gate; sets c.needApproval.
    function _checkLimits(ChainPeTypes.PaymentIntent calldata intent, address sessionKey, Ctx memory c)
        internal
        view
        returns (bytes memory)
    {
        Session storage s = sessions[sessionKey];
        uint256 amount = intent.amount;
        if (amount > s.cfg.maxPerTx) return abi.encodeWithSelector(OverPerTxCap.selector);
        if (uint256(dailySpent[sessionKey][c.day]) + amount > s.cfg.dailyCap) {
            return abi.encodeWithSelector(OverDailyCap.selector);
        }
        if (uint256(s.spentTotal) + amount > s.cfg.totalCap) return abi.encodeWithSelector(OverTotalCap.selector);
        if (amount > balanceOf[c.owner]) return abi.encodeWithSelector(InsufficientBalance.selector);

        uint256 payee = intent.payeeAgentId;
        if (s.cfg.recipientAllowlistOnly && !recipientAllowed[sessionKey][payee]) {
            return abi.encodeWithSelector(RecipientNotAllowed.selector, payee);
        }
        if (s.cfg.categoryAllowlistOnly) {
            bytes32 category = serviceRegistry.getService(intent.serviceId).category;
            if (!categoryAllowed[sessionKey][category]) {
                return abi.encodeWithSelector(CategoryNotAllowed.selector, category);
            }
        }

        c.needApproval = amount > s.cfg.approvalThreshold;
        return _checkTrust(s.cfg, payee, amount, intent.mode == ChainPeTypes.Mode.ESCROW, c);
    }

    /// The trust gate (B.2). It only blocks or asks for a human, never authorizes. A score that was never committed counts as
    /// score 0 / confidence 0: TrustScoreMissing when minTrustScore > 0 (fail closed), else owner approval when either approval
    /// band is set. Freshness and blocked flags apply only with minTrustScore > 0.
    function _checkTrust(SessionConfig storage cfg, uint256 payee, uint256 amount, bool isEscrow, Ctx memory c)
        internal
        view
        returns (bytes memory)
    {
        uint8 minScore = cfg.minTrustScore;
        if (minScore == 0 && cfg.approvalBelowScore == 0 && cfg.approvalBelowConfidence == 0) return "";
        TrustScoreRegistry.ScoreCommitment memory sc = trustRegistry.getScore(payee);
        bool missing = sc.committedAt == 0;
        if (minScore > 0) {
            if (missing) return abi.encodeWithSelector(TrustScoreMissing.selector, payee);
            if (sc.score < minScore) {
                return abi.encodeWithSelector(TrustScoreTooLow.selector, payee, sc.score, minScore);
            }
            if (sc.confidence < cfg.minConfidence) {
                return abi.encodeWithSelector(TrustConfidenceTooLow.selector, payee, sc.confidence, cfg.minConfidence);
            }
            // a commitment up to MAX_FUTURE_SKEW ahead of the chain clock has age 0
            if (block.timestamp > sc.computedAt && block.timestamp - sc.computedAt > cfg.maxScoreAge) {
                return abi.encodeWithSelector(TrustScoreStale.selector, payee, sc.computedAt);
            }
            if (sc.riskFlags & cfg.blockedRiskFlags != 0) {
                return abi.encodeWithSelector(RiskFlagBlocked.selector, payee, sc.riskFlags & cfg.blockedRiskFlags);
            }
            if (sc.score < cfg.fullTrustScore) {
                if (amount > cfg.reducedMaxPerTx) {
                    return abi.encodeWithSelector(OverReducedTrustCap.selector, payee, sc.score);
                }
                if (!isEscrow) return abi.encodeWithSelector(ReducedTrustRequiresEscrow.selector, payee, sc.score);
            }
        }
        if (
            (cfg.approvalBelowScore > 0 && sc.score < cfg.approvalBelowScore)
                || (cfg.approvalBelowConfidence > 0 && sc.confidence < cfg.approvalBelowConfidence)
        ) c.needApproval = true;
        return "";
    }

    // ------------------------------------------------------------------ internals: sessions

    function _validateConfig(SessionConfig calldata cfg) internal view {
        if (cfg.maxPerTx == 0) revert InvalidSessionConfig("maxPerTx");
        if (cfg.dailyCap == 0) revert InvalidSessionConfig("dailyCap");
        if (cfg.totalCap < cfg.maxPerTx) revert InvalidSessionConfig("totalCap");
        if (cfg.expiry <= block.timestamp || cfg.expiry > block.timestamp + MAX_SESSION_LIFETIME) {
            revert InvalidSessionConfig("expiry");
        }
        if (cfg.validAfter >= cfg.expiry) revert InvalidSessionConfig("validAfter");
        if (cfg.minTrustScore > MAX_SCORE) revert InvalidSessionConfig("minTrustScore");
        if (cfg.minConfidence > MAX_SCORE) revert InvalidSessionConfig("minConfidence");
        if (cfg.fullTrustScore > MAX_SCORE) revert InvalidSessionConfig("fullTrustScore");
        if (cfg.approvalBelowScore > MAX_SCORE) revert InvalidSessionConfig("approvalBelowScore");
        if (cfg.approvalBelowConfidence > MAX_SCORE) revert InvalidSessionConfig("approvalBelowConfidence");
        if (cfg.minTrustScore > 0) {
            if (cfg.maxScoreAge == 0) revert InvalidSessionConfig("maxScoreAge");
            if (cfg.fullTrustScore < cfg.minTrustScore) revert InvalidSessionConfig("fullTrustScore");
            if (cfg.reducedMaxPerTx > cfg.maxPerTx) revert InvalidSessionConfig("reducedMaxPerTx");
        } else {
            // these fields only act with the gate on; a non-zero value would look like protection that is not there
            if (cfg.minConfidence != 0) revert InvalidSessionConfig("minConfidence");
            if (cfg.blockedRiskFlags != 0) revert InvalidSessionConfig("blockedRiskFlags");
            if (cfg.fullTrustScore != 0) revert InvalidSessionConfig("fullTrustScore");
            if (cfg.reducedMaxPerTx != 0) revert InvalidSessionConfig("reducedMaxPerTx");
        }
    }

    function _ownedSession(address sessionKey) internal view returns (Session storage s) {
        s = sessions[sessionKey];
        if (s.owner == address(0)) revert SessionNotFound();
        if (s.owner != msg.sender) revert NotSessionOwner();
    }

    function _sessionLiveError(Session storage s) internal view returns (bytes memory) {
        if (!s.active) return abi.encodeWithSelector(SessionInactive.selector);
        if (block.timestamp < s.cfg.validAfter) return abi.encodeWithSelector(SessionNotYetValid.selector);
        if (block.timestamp > s.cfg.expiry) return abi.encodeWithSelector(SessionExpired.selector);
        return "";
    }

    function _requireLiveSession(address sessionKey, address owner) internal view {
        if (frozen[owner]) revert OwnerFrozen();
        _bubble(_sessionLiveError(sessions[sessionKey]));
    }

    // ------------------------------------------------------------------ internals: consumer actions

    /// UnknownSpend -> InvalidTarget (the spend went through the other contract) -> AuthDeadlinePassed.
    function _consumerSpend(bytes32 paymentId, address target, uint256 deadline)
        internal
        view
        returns (SpendRecord storage r)
    {
        r = spends[paymentId];
        if (r.owner == address(0)) revert UnknownSpend(paymentId);
        if (r.target != target) revert InvalidTarget();
        if (block.timestamp > deadline) revert AuthDeadlinePassed();
    }

    function _checkConsumerSig(
        address sessionKey,
        bytes32 paymentId,
        uint8 action,
        bytes32 dataHash,
        uint256 deadline,
        bytes calldata sig
    ) internal view {
        if (!SignatureChecker.isValidSignatureNow(
                sessionKey, hashConsumerAction(sessionKey, paymentId, action, dataHash, deadline), sig
            )) revert BadSessionSignature();
    }

    /// Reverts with an ABI-encoded custom error built by the checks (no-op when empty).
    function _bubble(bytes memory err) internal pure {
        if (err.length != 0) {
            assembly ("memory-safe") {
                revert(add(err, 32), mload(err))
            }
        }
    }
}
