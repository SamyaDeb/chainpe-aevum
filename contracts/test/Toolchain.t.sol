// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// Toolchain sanity: the remappings resolve, OpenZeppelin's storage-based
/// ReentrancyGuard (not the transient one) compiles for shanghai and works.
contract GuardedProbe is ReentrancyGuard {
    uint256 public calls;

    function enter() external nonReentrant {
        calls += 1;
        this.reenter();
    }

    function reenter() external nonReentrant {
        calls += 1;
    }
}

contract ToolchainTest is Test {
    GuardedProbe internal probe;

    function setUp() public {
        probe = new GuardedProbe();
    }

    function test_ReentrancyGuardBlocksReentry() public {
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        probe.enter();
        assertEq(probe.calls(), 0);
    }

    function test_GuardAllowsSequentialCalls() public {
        probe.reenter();
        probe.reenter();
        assertEq(probe.calls(), 2);
    }
}
