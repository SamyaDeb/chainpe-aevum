// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {M1TestIdentityRegistry} from "../src/temporary/M1TestIdentityRegistry.sol";

contract M1TestIdentityRegistryTest is Test {
    M1TestIdentityRegistry internal r;
    address internal alice = makeAddr("alice");

    event Registered(uint256 indexed agentId, address indexed owner, string agentURI);
    event URIUpdated(uint256 indexed agentId, string agentURI);

    function setUp() public {
        r = new M1TestIdentityRegistry();
    }

    function test_RegisterAndRead() public {
        vm.expectEmit(address(r));
        emit Registered(1, alice, "https://a.example/agent.json");
        vm.prank(alice);
        assertEq(r.register("https://a.example/agent.json"), 1);
        assertEq(r.agentCount(), 1);
        assertEq(r.ownerOf(1), alice);
        assertEq(r.getAgentWallet(1), alice);
        assertEq(r.tokenURI(1), "https://a.example/agent.json");
        assertTrue(r.isAuthorizedOrOwner(alice, 1));
        assertFalse(r.isAuthorizedOrOwner(address(this), 1));
        assertFalse(r.isAuthorizedOrOwner(address(0), 2)); // unknown id, zero spender
        assertEq(r.getAgentWallet(2), address(0));
        assertEq(bytes(r.KIND()).length > 0, true);
    }

    function test_SetAgentURI() public {
        vm.prank(alice);
        r.register("");
        vm.expectEmit(address(r));
        emit URIUpdated(1, "ipfs://new");
        vm.prank(alice);
        r.setAgentURI(1, "ipfs://new");
        assertEq(r.tokenURI(1), "ipfs://new");
        vm.expectRevert(abi.encodeWithSelector(M1TestIdentityRegistry.NotOwner.selector, 1, address(this)));
        r.setAgentURI(1, "x");
        string memory long = string(new bytes(257));
        vm.prank(alice);
        vm.expectRevert(M1TestIdentityRegistry.InvalidURI.selector);
        r.setAgentURI(1, long);
        vm.expectRevert(M1TestIdentityRegistry.InvalidURI.selector);
        r.register(long);
    }

    function test_UnknownAgent() public {
        vm.expectRevert(abi.encodeWithSelector(M1TestIdentityRegistry.UnknownAgent.selector, 9));
        r.ownerOf(9);
        vm.expectRevert(abi.encodeWithSelector(M1TestIdentityRegistry.UnknownAgent.selector, 9));
        r.tokenURI(9);
    }
}
