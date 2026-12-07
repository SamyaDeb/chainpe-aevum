// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {ChainPeAccessControl} from "../src/ChainPeAccessControl.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {MockIdentityRegistry} from "./mocks/MockIdentityRegistry.sol";
import {ITestIdentity} from "./utils/ITestIdentity.sol";

/// ServiceRegistry: every error, bounds, payTo = agentWallet, pause rules.
contract ServiceRegistryTest is Test {
    ServiceRegistry internal sr;
    ITestIdentity internal id;
    address internal token = makeAddr("tUSD8");
    address internal owner = makeAddr("owner");
    address internal wallet = makeAddr("wallet");
    address internal stranger = makeAddr("stranger");
    uint256 internal agent;

    event ServicePublished(
        bytes32 indexed serviceId,
        uint256 indexed agentId,
        bytes32 indexed category,
        address payTo,
        uint256 price,
        uint8 modes,
        string name,
        string endpoint,
        string metadataURI,
        bytes32 metadataHash
    );
    event ServiceUpdated(
        bytes32 indexed serviceId,
        uint256 indexed agentId,
        uint32 version,
        address payTo,
        uint256 price,
        uint8 modes,
        string endpoint,
        string metadataURI,
        bytes32 metadataHash
    );
    event ServiceActiveSet(bytes32 indexed serviceId, uint256 indexed agentId, bool active);

    /// MockIdentityRegistry by default; ServiceRegistryRealIdentityTest uses the upstream ERC-8004 registry.
    function _newIdentity() internal virtual returns (ITestIdentity) {
        return new MockIdentityRegistry();
    }

    function setUp() public {
        vm.chainId(44005); // the production rule (https only) by default
        vm.warp(1_800_000_000);
        id = _newIdentity();
        sr = new ServiceRegistry(id.registry(), token);
        agent = id.register(owner, "https://example.com/agent.json");
        id.setAgentWallet(agent, wallet);
    }

    function _input(string memory name) internal pure returns (ServiceRegistry.ServiceInput memory) {
        return ServiceRegistry.ServiceInput({
            name: name,
            price: 50_000,
            category: keccak256("research"),
            modes: 3,
            requiredValidator: address(0),
            minValidationScore: 0,
            completionWindow: 600,
            reviewWindow: 120,
            endpoint: "https://agent.example/research",
            metadataURI: "ipfs://bafymeta",
            metadataHash: keccak256("{}")
        });
    }

    function _publish(ServiceRegistry.ServiceInput memory input) internal returns (bytes32) {
        vm.prank(owner);
        return sr.publishService(agent, input);
    }

    function _expectPublishRevert(ServiceRegistry.ServiceInput memory input, bytes memory err) internal {
        vm.prank(owner);
        vm.expectRevert(err);
        sr.publishService(agent, input);
    }

    // ---------------------------------------------------------------- construction + roles

    function test_Constructor() public view {
        assertEq(address(sr.identityRegistry()), address(id.registry()));
        assertEq(sr.paymentToken(), token);
        assertTrue(sr.hasRole(sr.DEFAULT_ADMIN_ROLE(), address(this)));
        assertTrue(sr.hasRole(sr.PAUSER_ROLE(), address(this)));
        assertEq(sr.MAX_SERVICES_PER_AGENT(), 20);
        assertEq(sr.MIN_WINDOW(), 60);
        assertEq(sr.MAX_COMPLETION_WINDOW(), 30 days);
        assertEq(sr.MAX_REVIEW_WINDOW(), 7 days);
        assertEq(sr.MODE_DIRECT(), 1);
        assertEq(sr.MODE_ESCROW(), 2);
        assertEq(sr.serviceCount(), 0);
    }

    function test_AdminRenounceBlocked_OtherRolesRenounceable() public {
        bytes32 adminRole = sr.DEFAULT_ADMIN_ROLE();
        vm.expectRevert(ChainPeAccessControl.CannotRenounceAdmin.selector);
        sr.renounceRole(adminRole, address(this));
        sr.renounceRole(sr.PAUSER_ROLE(), address(this));
        assertFalse(sr.hasRole(sr.PAUSER_ROLE(), address(this)));
    }

    function test_PauseRoleGated() public {
        bytes32 pauser = sr.PAUSER_ROLE();
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, pauser)
        );
        sr.pause();
        sr.pause();
        assertTrue(sr.paused());
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, pauser)
        );
        sr.unpause();
        sr.unpause();
        assertFalse(sr.paused());
    }

    // ---------------------------------------------------------------- publish

    function test_Publish_StoresSnapshotAndEmits() public {
        ServiceRegistry.ServiceInput memory input = _input("research");
        bytes32 expectedId = keccak256(abi.encode(agent, keccak256(bytes("research"))));
        assertEq(sr.computeServiceId(agent, "research"), expectedId);
        vm.expectEmit(address(sr));
        emit ServicePublished(
            expectedId,
            agent,
            input.category,
            wallet,
            50_000,
            3,
            "research",
            "https://agent.example/research",
            "ipfs://bafymeta",
            keccak256("{}")
        );
        bytes32 sid = _publish(input);
        assertEq(sid, expectedId);

        ServiceRegistry.Service memory s = sr.getService(sid);
        assertEq(s.agentId, agent);
        assertEq(s.payTo, wallet, "payTo = agentWallet, not the owner");
        assertEq(s.token, token);
        assertEq(s.price, 50_000);
        assertEq(s.category, keccak256("research"));
        assertEq(s.modes, 3);
        assertEq(s.requiredValidator, address(0));
        assertEq(s.minValidationScore, 0);
        assertEq(s.completionWindow, 600);
        assertEq(s.reviewWindow, 120);
        assertTrue(s.active);
        assertEq(s.version, 0);
        assertEq(s.updatedAt, block.timestamp);
        assertEq(s.name, "research");
        assertEq(s.endpoint, "https://agent.example/research");
        assertEq(s.metadataURI, "ipfs://bafymeta");
        assertEq(s.metadataHash, keccak256("{}"));
        assertEq(sr.serviceCount(), 1);
        bytes32[] memory list = sr.servicesOf(agent);
        assertEq(list.length, 1);
        assertEq(list[0], sid);
    }

    function test_Publish_ByApprovedOperator() public {
        address op = makeAddr("ci-key");
        id.setOperator(agent, op, true);
        vm.prank(op);
        sr.publishService(agent, _input("x"));
        assertEq(sr.serviceCount(), 1);
    }

    function test_Publish_NotAgentOperator() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.NotAgentOperator.selector, agent, stranger));
        sr.publishService(agent, _input("research"));
    }

    // ---------------------------------------------------------------- validator independence

    function _validatorErr(address v) internal view returns (bytes memory) {
        return abi.encodeWithSelector(ServiceRegistry.ValidatorIsProvider.selector, agent, v);
    }

    function test_Publish_ValidatorIsProvider() public {
        address op = makeAddr("ci-key");
        id.setOperator(agent, op, true);
        address[3] memory bad = [owner, wallet, op];
        for (uint256 k = 0; k < bad.length; ++k) {
            ServiceRegistry.ServiceInput memory i = _input("x");
            i.requiredValidator = bad[k];
            _expectPublishRevert(i, _validatorErr(bad[k]));
        }
        // an independent validator and "no validator" both pass
        ServiceRegistry.ServiceInput memory ok = _input("x");
        ok.requiredValidator = makeAddr("validator");
        _publish(ok);
        _publish(_input("y"));
        assertEq(sr.serviceCount(), 2);
    }

    function test_Publish_ValidatorCheckedAfterWalletUnset() public {
        id.setAgentWallet(agent, address(0));
        ServiceRegistry.ServiceInput memory i = _input("x");
        i.requiredValidator = owner;
        _expectPublishRevert(i, abi.encodeWithSelector(ServiceRegistry.AgentWalletUnset.selector, agent));
    }

    function test_Update_ValidatorIsProvider() public {
        ServiceRegistry.ServiceInput memory i = _input("research");
        i.requiredValidator = makeAddr("validator");
        bytes32 sid = _publish(i);
        address[2] memory bad = [owner, wallet];
        for (uint256 k = 0; k < bad.length; ++k) {
            i.requiredValidator = bad[k];
            vm.prank(owner);
            vm.expectRevert(_validatorErr(bad[k]));
            sr.updateService(sid, i);
        }
        assertEq(sr.getService(sid).requiredValidator, makeAddr("validator"));
        // the payout wallet moves to the validator: update re-snapshots payTo, so it is checked against the new wallet
        address v2 = makeAddr("validator2");
        i.requiredValidator = v2;
        vm.prank(owner);
        sr.updateService(sid, i);
        id.setAgentWallet(agent, v2);
        vm.prank(owner);
        vm.expectRevert(_validatorErr(v2));
        sr.updateService(sid, i);
    }

    function test_RefreshPayTo_ValidatorIsProvider() public {
        address v = makeAddr("validator");
        ServiceRegistry.ServiceInput memory i = _input("research");
        i.requiredValidator = v;
        bytes32 sid = _publish(i);
        id.setAgentWallet(agent, v); // provider points its payout wallet at its own validator
        vm.prank(stranger);
        vm.expectRevert(_validatorErr(v));
        sr.refreshPayTo(sid);
        assertEq(sr.getService(sid).payTo, wallet); // snapshot unchanged
        // a service without a validator still refreshes
        bytes32 plain = _publish(_input("plain"));
        sr.refreshPayTo(plain);
        assertEq(sr.getService(plain).payTo, v);
    }

    function testFuzz_Publish_IndependentValidatorAccepted(address v) public {
        vm.assume(v != address(0) && v != owner && v != wallet);
        ServiceRegistry.ServiceInput memory i = _input("x");
        i.requiredValidator = v;
        _publish(i);
        assertEq(sr.getService(sr.computeServiceId(agent, "x")).requiredValidator, v);
    }

    function test_Publish_AgentWalletUnset() public {
        id.setAgentWallet(agent, address(0));
        _expectPublishRevert(_input("research"), abi.encodeWithSelector(ServiceRegistry.AgentWalletUnset.selector, agent));
    }

    function test_Publish_ServiceExists() public {
        bytes32 sid = _publish(_input("research"));
        _expectPublishRevert(_input("research"), abi.encodeWithSelector(ServiceRegistry.ServiceExists.selector, sid));
    }

    function test_Publish_ServiceLimitReached() public {
        for (uint256 i = 0; i < 20; ++i) {
            _publish(_input(string(abi.encodePacked("s", vm.toString(i)))));
        }
        assertEq(sr.servicesOf(agent).length, 20);
        _expectPublishRevert(_input("s20"), abi.encodeWithSelector(ServiceRegistry.ServiceLimitReached.selector, agent));
    }

    function test_Publish_WhenPaused() public {
        sr.pause();
        _expectPublishRevert(_input("research"), abi.encodeWithSelector(Pausable.EnforcedPause.selector));
    }

    // ---------------------------------------------------------------- input validation

    function _invalidString(bytes32 field) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(ServiceRegistry.InvalidString.selector, field);
    }

    function test_Validate_Name() public {
        _expectPublishRevert(_input(""), _invalidString("name"));
        _expectPublishRevert(_input("Research"), _invalidString("name")); // upper case
        _expectPublishRevert(_input("re search"), _invalidString("name"));
        _expectPublishRevert(_input("re_search"), _invalidString("name"));
        _expectPublishRevert(_input("re/search"), _invalidString("name"));
        _expectPublishRevert(_input("a!"), _invalidString("name"));
        _expectPublishRevert(_input("{"), _invalidString("name")); // just above 'z'
        _expectPublishRevert(_input(":"), _invalidString("name")); // just above '9'
        string memory n64 = "abcdefghijklmnopqrstuvwxyz0123456789-abcdefghijklmnopqrstuvwxyz0";
        assertEq(bytes(n64).length, 64);
        _publish(_input(n64)); // 64 bytes ok
        _expectPublishRevert(_input(string(abi.encodePacked(n64, "1"))), _invalidString("name")); // 65
        _publish(_input("a")); // 1 byte ok
        _publish(_input("0-9")); // digits and dash ok
    }

    function test_Validate_PriceCategoryModesScore() public {
        ServiceRegistry.ServiceInput memory i = _input("x");
        i.price = 0;
        _expectPublishRevert(i, abi.encodeWithSelector(ServiceRegistry.InvalidPrice.selector));
        i = _input("x");
        i.category = bytes32(0);
        _expectPublishRevert(i, _invalidString("category"));
        i = _input("x");
        i.modes = 0;
        _expectPublishRevert(i, abi.encodeWithSelector(ServiceRegistry.InvalidModes.selector));
        i.modes = 4;
        _expectPublishRevert(i, abi.encodeWithSelector(ServiceRegistry.InvalidModes.selector));
        i.modes = 7;
        _expectPublishRevert(i, abi.encodeWithSelector(ServiceRegistry.InvalidModes.selector));
        i = _input("x");
        i.requiredValidator = makeAddr("validator");
        i.minValidationScore = 101;
        _expectPublishRevert(i, abi.encodeWithSelector(ServiceRegistry.InvalidValidatorScore.selector));
        i.minValidationScore = 100;
        _publish(i);
        i = _input("direct-only");
        i.modes = 1;
        _publish(i);
        i = _input("escrow-only");
        i.modes = 2;
        _publish(i);
    }

    function test_Validate_Windows() public {
        ServiceRegistry.ServiceInput memory i = _input("x");
        bytes memory cw = abi.encodeWithSelector(ServiceRegistry.InvalidWindow.selector, bytes32("completionWindow"));
        bytes memory rw = abi.encodeWithSelector(ServiceRegistry.InvalidWindow.selector, bytes32("reviewWindow"));
        i.completionWindow = 59;
        _expectPublishRevert(i, cw);
        i.completionWindow = 30 days + 1;
        _expectPublishRevert(i, cw);
        i = _input("x");
        i.reviewWindow = 59;
        _expectPublishRevert(i, rw);
        i.reviewWindow = 7 days + 1;
        _expectPublishRevert(i, rw);
        i = _input("bounds-low");
        i.completionWindow = 60;
        i.reviewWindow = 60;
        _publish(i);
        i = _input("bounds-high");
        i.completionWindow = 30 days;
        i.reviewWindow = 7 days;
        _publish(i);
    }

    function test_Validate_Endpoint() public {
        ServiceRegistry.ServiceInput memory i = _input("x");
        i.endpoint = "https:/";
        _expectPublishRevert(i, _invalidString("endpoint")); // 7 bytes
        i.endpoint = "https://";
        _publish(i); // exactly 8 bytes, the minimum
        i = _input("y");
        i.endpoint = "ftp://agent.example";
        _expectPublishRevert(i, _invalidString("endpoint"));
        i.endpoint = "HTTPS://agent.example";
        _expectPublishRevert(i, _invalidString("endpoint"));
        i.endpoint = "http://agent.example";
        _expectPublishRevert(i, _invalidString("endpoint")); // http not allowed off 31337
        i.endpoint = string(abi.encodePacked("https://", _repeat("a", 248)));
        assertEq(bytes(i.endpoint).length, 256);
        _publish(i);
        i = _input("z");
        i.endpoint = string(abi.encodePacked("https://", _repeat("a", 249)));
        _expectPublishRevert(i, _invalidString("endpoint"));
    }

    function test_Validate_HttpAllowedOnlyOnLocalChain() public {
        vm.chainId(31337);
        ServiceRegistry.ServiceInput memory i = _input("local");
        i.endpoint = "http://127.0.0.1:4021/research";
        _publish(i);
        i = _input("local2");
        i.endpoint = "http:/x"; // still needs the full prefix
        _expectPublishRevert(i, _invalidString("endpoint"));
        vm.chainId(1);
        i = _input("mainnet");
        i.endpoint = "http://127.0.0.1:4021/research";
        _expectPublishRevert(i, _invalidString("endpoint"));
    }

    function test_Validate_Metadata() public {
        ServiceRegistry.ServiceInput memory i = _input("x");
        i.metadataURI = "";
        i.metadataHash = bytes32(0);
        _publish(i); // no metadata: ok
        i = _input("y");
        i.metadataURI = "";
        _expectPublishRevert(i, _invalidString("metadataHash")); // hash without URI
        i = _input("y");
        i.metadataHash = bytes32(0);
        _expectPublishRevert(i, _invalidString("metadataHash")); // URI without hash
        i = _input("y");
        i.metadataURI = "http://meta.example/x.json";
        _expectPublishRevert(i, _invalidString("metadataURI"));
        i.metadataURI = "ipfs:/";
        _expectPublishRevert(i, _invalidString("metadataURI"));
        i.metadataURI = string(abi.encodePacked("ipfs://", _repeat("b", 249)));
        assertEq(bytes(i.metadataURI).length, 256);
        _publish(i);
        i = _input("z");
        i.metadataURI = string(abi.encodePacked("ipfs://", _repeat("b", 250)));
        _expectPublishRevert(i, _invalidString("metadataURI"));
        i.metadataURI = "https://meta.example/x.json";
        _publish(i);
    }

    // ---------------------------------------------------------------- update

    function test_Update() public {
        bytes32 sid = _publish(_input("research"));
        address wallet2 = makeAddr("wallet2");
        id.setAgentWallet(agent, wallet2);
        ServiceRegistry.ServiceInput memory i = _input("research");
        i.price = 75_000;
        i.modes = 2;
        i.endpoint = "https://agent.example/v2";
        i.metadataURI = "";
        i.metadataHash = bytes32(0);
        vm.warp(block.timestamp + 10);
        vm.expectEmit(address(sr));
        emit ServiceUpdated(sid, agent, 1, wallet2, 75_000, 2, "https://agent.example/v2", "", bytes32(0));
        vm.prank(owner);
        sr.updateService(sid, i);
        ServiceRegistry.Service memory s = sr.getService(sid);
        assertEq(s.version, 1);
        assertEq(s.price, 75_000);
        assertEq(s.payTo, wallet2, "update re-snapshots payTo");
        assertEq(s.updatedAt, block.timestamp);
        assertTrue(s.active);
        assertEq(sr.serviceCount(), 1);
    }

    function test_Update_Reverts() public {
        bytes32 sid = _publish(_input("research"));
        bytes32 missing = sr.computeServiceId(agent, "nope");
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.ServiceNotFound.selector, missing));
        sr.updateService(missing, _input("nope"));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.NotAgentOperator.selector, agent, stranger));
        sr.updateService(sid, _input("research"));
        vm.prank(owner);
        vm.expectRevert(ServiceRegistry.NameChangeNotAllowed.selector);
        sr.updateService(sid, _input("research2"));
        ServiceRegistry.ServiceInput memory bad = _input("research");
        bad.price = 0;
        vm.prank(owner);
        vm.expectRevert(ServiceRegistry.InvalidPrice.selector);
        sr.updateService(sid, bad);
        id.setAgentWallet(agent, address(0));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.AgentWalletUnset.selector, agent));
        sr.updateService(sid, _input("research"));
        id.setAgentWallet(agent, wallet);
        sr.pause();
        vm.prank(owner);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        sr.updateService(sid, _input("research"));
    }

    // ---------------------------------------------------------------- active flag

    function test_SetActive_DeactivationNeverPausable() public {
        bytes32 sid = _publish(_input("research"));
        sr.pause();
        vm.expectEmit(address(sr));
        emit ServiceActiveSet(sid, agent, false);
        vm.prank(owner);
        sr.setServiceActive(sid, false); // I-10
        assertFalse(sr.getService(sid).active);
        vm.prank(owner);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        sr.setServiceActive(sid, true);
        sr.unpause();
        vm.prank(owner);
        sr.setServiceActive(sid, true);
        assertTrue(sr.getService(sid).active);
    }

    function test_SetActive_Reverts() public {
        bytes32 sid = _publish(_input("research"));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.NotAgentOperator.selector, agent, stranger));
        sr.setServiceActive(sid, false);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.ServiceNotFound.selector, bytes32(uint256(1))));
        sr.setServiceActive(bytes32(uint256(1)), false);
    }

    // ---------------------------------------------------------------- refreshPayTo (identity transfer)

    function test_RefreshPayTo_AfterTransfer() public {
        bytes32 sid = _publish(_input("research"));
        address buyer = makeAddr("buyer");
        id.transfer(agent, buyer); // upstream clears the agentWallet
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.AgentWalletUnset.selector, agent));
        sr.refreshPayTo(sid);
        id.setAgentWallet(agent, buyer);
        vm.expectEmit(address(sr));
        emit ServiceUpdated(sid, agent, 1, buyer, 50_000, 3, "https://agent.example/research", "ipfs://bafymeta", keccak256("{}"));
        vm.prank(stranger); // permissionless: only copies the registry's wallet
        sr.refreshPayTo(sid);
        assertEq(sr.getService(sid).payTo, buyer);
        // the old owner lost operator rights with the identity
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.NotAgentOperator.selector, agent, owner));
        sr.setServiceActive(sid, false);
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.ServiceNotFound.selector, bytes32(0)));
        sr.refreshPayTo(bytes32(0));
    }

    // ---------------------------------------------------------------- isPayable

    function test_IsPayable() public {
        bytes32 sid = _publish(_input("research")); // modes 3
        assertTrue(sr.isPayable(sid, wallet, 50_000, 0));
        assertTrue(sr.isPayable(sid, wallet, 50_000, 1));
        assertFalse(sr.isPayable(sid, wallet, 50_000, 2)); // not a Mode value
        assertFalse(sr.isPayable(sid, owner, 50_000, 0)); // wrong payTo
        assertFalse(sr.isPayable(sid, wallet, 50_001, 0)); // wrong price
        assertFalse(sr.isPayable(bytes32(0), wallet, 50_000, 0)); // unknown
        ServiceRegistry.ServiceInput memory i = _input("escrow-only");
        i.modes = 2;
        bytes32 e = _publish(i);
        assertFalse(sr.isPayable(e, wallet, 50_000, 0));
        assertTrue(sr.isPayable(e, wallet, 50_000, 1));
        vm.prank(owner);
        sr.setServiceActive(sid, false);
        assertFalse(sr.isPayable(sid, wallet, 50_000, 0)); // inactive
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_PublishPriceAndWindows(uint256 price, uint32 cw, uint32 rw) public {
        price = bound(price, 1, type(uint256).max);
        cw = uint32(bound(cw, 60, 30 days));
        rw = uint32(bound(rw, 60, 7 days));
        ServiceRegistry.ServiceInput memory i = _input("fuzz");
        i.price = price;
        i.completionWindow = cw;
        i.reviewWindow = rw;
        bytes32 sid = _publish(i);
        assertTrue(sr.isPayable(sid, wallet, price, 0));
    }

    function _repeat(string memory s, uint256 n) internal pure returns (string memory out) {
        for (uint256 i = 0; i < n; ++i) {
            out = string(abi.encodePacked(out, s));
        }
    }
}
