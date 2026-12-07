// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice TEST ONLY. A stand-in PaymentPolicy for: exposes the wiring getters setPolicyContract checks, and can pay as the
///         policy (payer = this contract) through settleWithAllowance / fundWithAllowance via `exec`.
contract MockPolicyWiring {
    address public payment;
    address public escrow;

    constructor(address payment_, address escrow_) {
        payment = payment_;
        escrow = escrow_;
    }

    function exec(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    function approve(address token, address spender, uint256 amount) external {
        (bool ok,) = token.call(abi.encodeWithSignature("approve(address,uint256)", spender, amount));
        require(ok, "approve");
    }
}
