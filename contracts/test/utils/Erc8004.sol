// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

// TEST ONLY. Interfaces for the upstream ERC-8004 registries (contracts/src/vendor/erc8004/, commit in scripts/erc8004-upstream.json),
// written from the upstream sources so tests can call functions ChainPe's production interfaces do not need.
// ChainPe and its tests never import the vendored files: they are compiled with via-IR (foundry.toml) and deployed with
// deployCode, the same bootstrap the deploy script uses (proxy -> HardhatMinimalUUPS -> upgradeToAndCall(real impl, initialize)).

interface IErc8004Identity {
    struct MetadataEntry {
        string metadataKey;
        bytes metadataValue;
    }

    event Registered(uint256 indexed agentId, string agentURI, address indexed owner);
    event MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue);

    function register() external returns (uint256);
    function register(string calldata agentURI) external returns (uint256);
    function register(string calldata agentURI, MetadataEntry[] calldata metadata) external returns (uint256);
    function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes calldata signature) external;
    function unsetAgentWallet(uint256 agentId) external;
    function setAgentURI(uint256 agentId, string calldata newURI) external;
    function getMetadata(uint256 agentId, string calldata key) external view returns (bytes memory);
    function getAgentWallet(uint256 agentId) external view returns (address);
    function isAuthorizedOrOwner(address spender, uint256 agentId) external view returns (bool);
    function ownerOf(uint256 agentId) external view returns (address);
    function tokenURI(uint256 agentId) external view returns (string memory);
    function approve(address to, uint256 agentId) external;
    function setApprovalForAll(address op, bool ok) external;
    function transferFrom(address from, address to, uint256 agentId) external;
    function eip712Domain()
        external
        view
        returns (bytes1, string memory, string memory, uint256, address, bytes32, uint256[] memory);
}

interface IErc8004Reputation {
    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external;
    function getLastIndex(uint256 agentId, address client) external view returns (uint64);
    function readFeedback(uint256 agentId, address client, uint64 index)
        external
        view
        returns (int128 value, uint8 valueDecimals, string memory tag1, string memory tag2, bool isRevoked);
    function getIdentityRegistry() external view returns (address);
}

interface IErc8004Validation {
    function validationRequest(address validator, uint256 agentId, string calldata requestURI, bytes32 requestHash)
        external;
    function validationResponse(
        bytes32 requestHash,
        uint8 response,
        string calldata responseURI,
        bytes32 responseHash,
        string calldata tag
    ) external;
    function getIdentityRegistry() external view returns (address);
}

interface IUUPS {
    function upgradeToAndCall(address impl, bytes calldata data) external payable;
    function owner() external view returns (address);
    function getVersion() external view returns (string memory);
    function transferOwnership(address newOwner) external;
}

struct Erc8004Registries {
    address identity;
    address reputation;
    address validation;
}

/// Deploys the three registries with the upstream bootstrap pattern. The caller (msg.sender of initialize) becomes the owner.
library Erc8004Deploy {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    string internal constant MINIMAL = "src/vendor/erc8004/HardhatMinimalUUPS.sol:HardhatMinimalUUPS";
    string internal constant PROXY = "src/vendor/erc8004/ERC1967Proxy.sol:ERC1967Proxy";

    function proxy(address minimal, address identityForSlot0) internal returns (address) {
        return vm.deployCode(PROXY, abi.encode(minimal, abi.encodeWithSignature("initialize(address)", identityForSlot0)));
    }

    function deployAll() internal returns (Erc8004Registries memory r) {
        address minimal = vm.deployCode(MINIMAL);
        r.identity = proxy(minimal, address(0));
        IUUPS(r.identity).upgradeToAndCall(
            vm.deployCode("IdentityRegistryUpgradeable.sol:IdentityRegistryUpgradeable"),
            abi.encodeWithSignature("initialize()")
        );
        r.reputation = proxy(minimal, r.identity);
        IUUPS(r.reputation).upgradeToAndCall(
            vm.deployCode("ReputationRegistryUpgradeable.sol:ReputationRegistryUpgradeable"),
            abi.encodeWithSignature("initialize(address)", r.identity)
        );
        r.validation = proxy(minimal, r.identity);
        IUUPS(r.validation).upgradeToAndCall(
            vm.deployCode("ValidationRegistryUpgradeable.sol:ValidationRegistryUpgradeable"),
            abi.encodeWithSignature("initialize(address)", r.identity)
        );
    }
}
