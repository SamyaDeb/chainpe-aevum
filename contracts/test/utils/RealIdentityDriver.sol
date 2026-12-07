// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {AlwaysValid1271} from "../mocks/AlwaysValid1271.sol";
import {Erc8004Deploy, Erc8004Registries, IErc8004Identity} from "./Erc8004.sol";
import {ITestIdentity} from "./ITestIdentity.sol";

/// @notice TEST ONLY. Drives the real upstream ERC-8004 IdentityRegistry (deployed behind its UUPS proxy) through the ITestIdentity
///         operations, acting as the agent owner with vm.prank. Like DeployErc8004.s.sol, it reserves agentId 0 (upstream ids start at 0;
///         ChainPe uses 0 for "no identity"), so test agents start at 1.
contract RealIdentityDriver is ITestIdentity {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant RESERVED_OWNER = address(0xdEaD);

    Erc8004Registries public regs;
    IErc8004Identity public immutable real;
    bytes internal alwaysValid;

    constructor() {
        regs = Erc8004Deploy.deployAll();
        real = IErc8004Identity(regs.identity);
        alwaysValid = address(new AlwaysValid1271()).code;
        vm.prank(RESERVED_OWNER);
        uint256 zero = real.register("chainpe:reserved-agent-0");
        require(zero == 0, "agent 0 not reserved");
    }

    function registry() external view returns (IIdentityRegistry) {
        return IIdentityRegistry(address(real));
    }

    function register(address owner, string calldata uri) external returns (uint256 agentId) {
        vm.prank(owner);
        agentId = real.register(uri);
    }

    function setAgentWallet(uint256 agentId, address wallet) external {
        address owner = real.ownerOf(agentId);
        if (wallet == address(0)) {
            vm.prank(owner);
            real.unsetAgentWallet(agentId);
            return;
        }
        bytes memory code = wallet.code;
        vm.etch(wallet, alwaysValid);
        vm.prank(owner);
        real.setAgentWallet(agentId, wallet, block.timestamp, "");
        vm.etch(wallet, code);
    }

    function setOperator(uint256 agentId, address op, bool ok) external {
        vm.prank(real.ownerOf(agentId));
        real.approve(ok ? op : address(0), agentId);
    }

    function transfer(uint256 agentId, address to) external {
        address owner = real.ownerOf(agentId);
        vm.prank(owner);
        real.transferFrom(owner, to, agentId);
    }
}
