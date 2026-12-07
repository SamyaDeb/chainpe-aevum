// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployErc8004, IBootstrap, IIdentity} from "../script/DeployErc8004.s.sol";

/// DeployErc8004 with its own identity registry (M2 behaviour) and on top of an existing one (Aevum's).
contract DeployErc8004Test is Test {
    address internal constant FACTORY = 0x4e59b44847b379578588920cA78FbF26c0B4956C; // deployed by forge in every test EVM
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    DeployErc8004 internal script;
    address internal deployer;

    function setUp() public {
        script = new DeployErc8004();
        (, deployer,) = vm.readCallers();
    }

    /// Someone else's identity registry, already in use: agents 0 and 1 belong to strangers.
    function _foreignIdentity() internal returns (address id, address stranger) {
        id = script.deploy(FACTORY, "foreign", address(0)).identity.proxy;
        stranger = makeAddr("stranger");
        vm.prank(stranger);
        assertEq(IIdentity(id).register("https://example.com/1.json"), 1);
    }

    function test_OwnIdentity_ParksAgentZero() public {
        DeployErc8004.Result memory r = script.deploy(FACTORY, "t1", address(0));
        assertEq(IIdentity(r.identity.proxy).ownerOf(0), DEAD);
        assertEq(IBootstrap(r.identity.proxy).owner(), deployer);
        assertEq(IBootstrap(r.reputation.proxy).getIdentityRegistry(), r.identity.proxy);
        assertEq(IBootstrap(r.validation.proxy).getIdentityRegistry(), r.identity.proxy);
    }

    function test_ExistingIdentity_OnlyTwoRegistries_IdentityUntouched() public {
        (address id, address stranger) = _foreignIdentity();
        DeployErc8004.Result memory r = script.deploy(FACTORY, "t2", id);
        assertEq(r.identity.proxy, id);
        assertGt(r.identity.implementation.code.length, 0);
        assertEq(IBootstrap(r.reputation.proxy).getIdentityRegistry(), id);
        assertEq(IBootstrap(r.validation.proxy).getIdentityRegistry(), id);
        assertEq(IBootstrap(r.reputation.proxy).owner(), deployer);
        assertEq(IBootstrap(r.validation.proxy).owner(), deployer);
        // nothing registered or moved there by the script: the next id is still 2
        vm.prank(stranger);
        assertEq(IIdentity(id).register("https://example.com/2.json"), 2);
    }

    function _fails(string memory salt, address id, string memory reason) internal {
        vm.expectRevert(bytes(reason));
        script.deploy(FACTORY, salt, id);
        try vm.stopBroadcast() {} catch {}
    }

    function test_ExistingIdentity_Rejected() public {
        (address id,) = _foreignIdentity();
        _fails("t3", makeAddr("empty"), "DeployErc8004: no code at CHAINPE_EXISTING_IDENTITY_REGISTRY");
        vm.mockCall(id, abi.encodeWithSignature("getVersion()"), abi.encode("3.0.0"));
        _fails("t3", id, "DeployErc8004: unexpected getVersion()");
        vm.clearMockedCalls();
        _fails("foreign", id, "DeployErc8004: reputation already deployed; bump CHAINPE_ERC8004_SALT_VERSION");
    }
}
