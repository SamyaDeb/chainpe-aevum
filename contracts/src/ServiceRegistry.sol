// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ChainPeAccessControl} from "./ChainPeAccessControl.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";

/// @title ServiceRegistry
/// @notice Service listings of ERC-8004 agents (CONTRACT_SPECIFICATION.md §2). Rich metadata stays off-chain
///         (`metadataURI` + `metadataHash`). `payTo` is always the agent's ERC-8004 `agentWallet`, never a free address.
contract ServiceRegistry is ChainPeAccessControl, Pausable {
    uint256 public constant MAX_SERVICES_PER_AGENT = 20;
    uint32 public constant MIN_WINDOW = 60; // seconds
    uint32 public constant MAX_COMPLETION_WINDOW = 30 days;
    uint32 public constant MAX_REVIEW_WINDOW = 7 days;
    uint8 public constant MODE_DIRECT = 1; // bit flags for Service.modes
    uint8 public constant MODE_ESCROW = 2;

    uint256 internal constant MAX_NAME = 64;
    uint256 internal constant MIN_ENDPOINT = 8;
    uint256 internal constant MAX_URI = 256;
    uint256 internal constant LOCAL_CHAIN_ID = 31337; // the only chain where http:// endpoints are allowed

    IIdentityRegistry public immutable identityRegistry;
    address public immutable paymentToken; // tUSD8

    struct ServiceInput {
        string name; // 1..64 bytes, [a-z0-9-]
        uint256 price; // atomic units, > 0
        bytes32 category; // keccak256 of a lower-case category slug, != 0
        uint8 modes; // MODE_DIRECT | MODE_ESCROW, != 0, no other bits
        address requiredValidator; // 0 = no validator gate
        uint8 minValidationScore; // 0..100, used only if requiredValidator != 0
        uint32 completionWindow; // seconds, MIN_WINDOW..MAX_COMPLETION_WINDOW
        uint32 reviewWindow; // seconds, MIN_WINDOW..MAX_REVIEW_WINDOW
        string endpoint; // 8..256 bytes, "https://" ("http://" only when chainid == 31337)
        string metadataURI; // 0..256 bytes, ipfs:// or https://
        bytes32 metadataHash; // keccak256 of the metadata JSON bytes; 0 iff metadataURI is empty
    }

    struct Service {
        uint256 agentId;
        address payTo; // snapshot of IdentityRegistry.getAgentWallet(agentId) at publish/update/refresh
        address token;
        uint256 price;
        bytes32 category;
        uint8 modes;
        address requiredValidator;
        uint8 minValidationScore;
        uint32 completionWindow;
        uint32 reviewWindow;
        bool active;
        uint32 version; // ++ on every update (and payTo refresh)
        uint64 updatedAt;
        string name;
        string endpoint;
        string metadataURI;
        bytes32 metadataHash;
    }

    mapping(bytes32 => Service) internal _services;
    mapping(uint256 => bytes32[]) internal _servicesOf;
    uint256 public serviceCount;

    event ServicePublished(
        bytes32 indexed serviceId,
        uint256 indexed agentId,
        bytes32 indexed category,
        address payTo,
        uint256 price,
        uint8 modes,
        string name,
        string endpoint,
        string metadataURI,
        bytes32 metadataHash
    );
    event ServiceUpdated(
        bytes32 indexed serviceId,
        uint256 indexed agentId,
        uint32 version,
        address payTo,
        uint256 price,
        uint8 modes,
        string endpoint,
        string metadataURI,
        bytes32 metadataHash
    );
    event ServiceActiveSet(bytes32 indexed serviceId, uint256 indexed agentId, bool active);

    error NotAgentOperator(uint256 agentId, address caller);
    error AgentWalletUnset(uint256 agentId);
    error ServiceExists(bytes32 serviceId);
    error ServiceNotFound(bytes32 serviceId);
    error ServiceLimitReached(uint256 agentId);
    error InvalidString(bytes32 field);
    error InvalidPrice();
    error InvalidModes();
    error InvalidWindow(bytes32 field);
    error InvalidValidatorScore();
    error NameChangeNotAllowed();
    error ValidatorIsProvider(uint256 agentId, address validator);

    constructor(IIdentityRegistry identityRegistry_, address paymentToken_) ChainPeAccessControl(msg.sender) {
        identityRegistry = identityRegistry_;
        paymentToken = paymentToken_;
    }

    // ------------------------------------------------------------------ admin

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    // ------------------------------------------------------------------ writes

    function computeServiceId(uint256 agentId, string calldata name) public pure returns (bytes32) {
        return keccak256(abi.encode(agentId, keccak256(bytes(name))));
    }

    function publishService(uint256 agentId, ServiceInput calldata input)
        external
        whenNotPaused
        returns (bytes32 serviceId)
    {
        _requireOperator(agentId);
        _validate(input);
        address payTo = _agentWallet(agentId);
        _requireIndependentValidator(agentId, input.requiredValidator, payTo);
        serviceId = computeServiceId(agentId, input.name);
        if (bytes(_services[serviceId].name).length != 0) revert ServiceExists(serviceId); // name is never empty
        bytes32[] storage list = _servicesOf[agentId];
        if (list.length >= MAX_SERVICES_PER_AGENT) revert ServiceLimitReached(agentId);

        Service storage s = _services[serviceId];
        s.agentId = agentId;
        s.token = paymentToken;
        s.active = true;
        s.name = input.name;
        _write(s, input, payTo);
        list.push(serviceId);
        serviceCount += 1;

        _emitPublished(serviceId, s);
    }

    function updateService(bytes32 serviceId, ServiceInput calldata input) external whenNotPaused {
        Service storage s = _existing(serviceId);
        _requireOperator(s.agentId);
        if (keccak256(bytes(input.name)) != keccak256(bytes(s.name))) revert NameChangeNotAllowed();
        _validate(input);
        address payTo = _agentWallet(s.agentId);
        _requireIndependentValidator(s.agentId, input.requiredValidator, payTo);
        s.version += 1;
        _write(s, input, payTo);
        _emitUpdated(serviceId, s);
    }

    /// Deactivation is never pausable (I-10); re-activation is.
    function setServiceActive(bytes32 serviceId, bool active) external {
        Service storage s = _existing(serviceId);
        _requireOperator(s.agentId);
        if (active) _requireNotPaused();
        s.active = active;
        s.updatedAt = uint64(block.timestamp);
        emit ServiceActiveSet(serviceId, s.agentId, active);
    }

    /// Re-snapshot payTo from the identity registry (after setAgentWallet or an identity transfer).
    /// Callable by anyone: it can only copy the registry's current agentWallet. Reverts AgentWalletUnset when it is cleared,
    /// and ValidatorIsProvider when the new wallet is the service's requiredValidator (T-213).
    function refreshPayTo(bytes32 serviceId) external {
        Service storage s = _existing(serviceId);
        address payTo = _agentWallet(s.agentId);
        _requireIndependentValidator(s.agentId, s.requiredValidator, payTo);
        s.payTo = payTo;
        s.version += 1;
        s.updatedAt = uint64(block.timestamp);
        _emitUpdated(serviceId, s);
    }

    // ------------------------------------------------------------------ views

    function getService(bytes32 serviceId) external view returns (Service memory) {
        return _services[serviceId];
    }

    /// `mode` is a ChainPeTypes.Mode value (0 = DIRECT, 1 = ESCROW), as carried by a PaymentIntent.
    function isPayable(bytes32 serviceId, address payTo, uint256 amount, uint8 mode) external view returns (bool) {
        Service storage s = _services[serviceId];
        if (mode > 1) return false;
        return s.active && s.payTo == payTo && s.price == amount && (s.modes & (uint8(1) << mode)) != 0;
    }

    function servicesOf(uint256 agentId) external view returns (bytes32[] memory) {
        return _servicesOf[agentId];
    }

    // ------------------------------------------------------------------ internals

    function _existing(bytes32 serviceId) internal view returns (Service storage s) {
        s = _services[serviceId];
        if (bytes(s.name).length == 0) revert ServiceNotFound(serviceId); // existence by name: agentId 0 may be valid upstream
    }

    function _requireOperator(uint256 agentId) internal view {
        if (!identityRegistry.isAuthorizedOrOwner(msg.sender, agentId)) revert NotAgentOperator(agentId, msg.sender);
    }

    function _agentWallet(uint256 agentId) internal view returns (address w) {
        w = identityRegistry.getAgentWallet(agentId);
        if (w == address(0)) revert AgentWalletUnset(agentId);
    }

    /// T-213: a validator gate is meaningless if the provider validates itself. The validator must not be the payout wallet
    /// (`payTo`, the agentWallet) nor the agent's owner or an approved operator (`isAuthorizedOrOwner`). This is a cheap
    /// same-key check only: an unrelated EOA the provider also controls is not detectable on-chain (trust engine's job).
    function _requireIndependentValidator(uint256 agentId, address validator, address payTo) internal view {
        if (validator == address(0)) return;
        if (validator == payTo || identityRegistry.isAuthorizedOrOwner(validator, agentId)) {
            revert ValidatorIsProvider(agentId, validator);
        }
    }

    function _write(Service storage s, ServiceInput calldata input, address payTo) internal {
        s.payTo = payTo;
        s.price = input.price;
        s.category = input.category;
        s.modes = input.modes;
        s.requiredValidator = input.requiredValidator;
        s.minValidationScore = input.minValidationScore;
        s.completionWindow = input.completionWindow;
        s.reviewWindow = input.reviewWindow;
        s.updatedAt = uint64(block.timestamp);
        s.endpoint = input.endpoint;
        s.metadataURI = input.metadataURI;
        s.metadataHash = input.metadataHash;
    }

    function _emitPublished(bytes32 serviceId, Service storage s) internal {
        emit ServicePublished(
            serviceId, s.agentId, s.category, s.payTo, s.price, s.modes, s.name, s.endpoint, s.metadataURI, s.metadataHash
        );
    }

    function _emitUpdated(bytes32 serviceId, Service storage s) internal {
        emit ServiceUpdated(
            serviceId, s.agentId, s.version, s.payTo, s.price, s.modes, s.endpoint, s.metadataURI, s.metadataHash
        );
    }

    function _validate(ServiceInput calldata input) internal view {
        bytes calldata name = bytes(input.name);
        if (name.length == 0 || name.length > MAX_NAME) revert InvalidString("name");
        for (uint256 i = 0; i < name.length; ++i) {
            // bounded by MAX_NAME
            bytes1 c = name[i];
            bool ok = (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "-";
            if (!ok) revert InvalidString("name");
        }
        if (input.price == 0) revert InvalidPrice();
        if (input.category == bytes32(0)) revert InvalidString("category");
        if (input.modes == 0 || input.modes & ~(MODE_DIRECT | MODE_ESCROW) != 0) revert InvalidModes();
        if (input.minValidationScore > 100) revert InvalidValidatorScore();
        if (input.completionWindow < MIN_WINDOW || input.completionWindow > MAX_COMPLETION_WINDOW) {
            revert InvalidWindow("completionWindow");
        }
        if (input.reviewWindow < MIN_WINDOW || input.reviewWindow > MAX_REVIEW_WINDOW) {
            revert InvalidWindow("reviewWindow");
        }

        bytes calldata ep = bytes(input.endpoint);
        if (ep.length < MIN_ENDPOINT || ep.length > MAX_URI) revert InvalidString("endpoint");
        bool https = _startsWith(ep, "https://");
        if (!https && !(block.chainid == LOCAL_CHAIN_ID && _startsWith(ep, "http://"))) {
            revert InvalidString("endpoint");
        }

        bytes calldata uri = bytes(input.metadataURI);
        if (uri.length > MAX_URI) revert InvalidString("metadataURI");
        if (uri.length == 0) {
            if (input.metadataHash != bytes32(0)) revert InvalidString("metadataHash");
        } else {
            if (!_startsWith(uri, "ipfs://") && !_startsWith(uri, "https://")) revert InvalidString("metadataURI");
            if (input.metadataHash == bytes32(0)) revert InvalidString("metadataHash");
        }
    }

    function _startsWith(bytes calldata s, bytes memory prefix) internal pure returns (bool) {
        if (s.length < prefix.length) return false;
        for (uint256 i = 0; i < prefix.length; ++i) {
            // bounded by the prefix length (<= 8)
            if (s[i] != prefix[i]) return false;
        }
        return true;
    }
}
