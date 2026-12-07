// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC3009} from "../../src/interfaces/IERC3009.sol";

/// @notice TEST ONLY. The smallest contract that pulls tUSD8 with receiveWithAuthorization (msg.sender == to),
///         used by scripts/verify-token.ts on an anvil fork of Aevum.
contract Eip3009TestReceiver {
    function pull(
        address token,
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external {
        IERC3009(token).receiveWithAuthorization(from, address(this), value, validAfter, validBefore, nonce, signature);
    }
}
