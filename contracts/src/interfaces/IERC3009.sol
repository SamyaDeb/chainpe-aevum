// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The EIP-3009 functions of tUSD8 that ChainPe uses (AEVUM_NETWORK_CONFIGURATION.md §2).
///         `receiveWithAuthorization` requires msg.sender == to (PAYMENT_CONTRACT.md §3).
interface IERC3009 {
    /// bytes overload: 65-byte ECDSA signature, or ERC-1271 bytes for contract wallets.
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;

    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}
