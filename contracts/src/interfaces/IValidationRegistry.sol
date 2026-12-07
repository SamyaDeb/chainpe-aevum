// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The subset of the ERC-8004 ValidationRegistry that ChainPe calls (CONTRACT_SPECIFICATION.md §7).
interface IValidationRegistry {
    function getValidationStatus(bytes32 requestHash)
        external
        view
        returns (
            address validatorAddress,
            uint256 agentId,
            uint8 response,
            bytes32 responseHash,
            string memory tag,
            uint256 lastUpdate
        );
}
