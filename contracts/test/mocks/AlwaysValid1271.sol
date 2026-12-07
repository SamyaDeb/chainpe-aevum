// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice TEST ONLY. ERC-1271 code that accepts any signature. RealIdentityDriver etches it onto an arbitrary test address for
///         one `setAgentWallet` call, so suites written against the mock can name any address as a wallet. The real ECDSA and
///         ERC-1271 proof paths are tested with real keys in test/erc8004/Erc8004Compat.t.sol.
contract AlwaysValid1271 {
    function isValidSignature(bytes32, bytes memory) external pure returns (bytes4) {
        return 0x1626ba7e;
    }
}
