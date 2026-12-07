// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {IValidationRegistry} from "../../src/interfaces/IValidationRegistry.sol";
import {ServiceRegistry} from "../../src/ServiceRegistry.sol";
import {MockERC1271Wallet} from "../mocks/MockERC1271Wallet.sol";
import {
    Erc8004Deploy,
    Erc8004Registries,
    IErc8004Identity,
    IErc8004Reputation,
    IErc8004Validation,
    IUUPS
} from "../utils/Erc8004.sol";

/// interface compatibility of the pinned upstream ERC-8004 registries (contracts/src/vendor/erc8004/, unmodified) with
/// every function ChainPe uses.
/// The registries are deployed with the upstream bootstrap (proxy -> HardhatMinimalUUPS -> upgradeToAndCall(impl, initialize)).
/// Drift found here is recorded
contract Erc8004CompatTest is Test {
    Erc8004Registries internal r;
    IErc8004Identity internal idr;
    IErc8004Reputation internal rep;
    IErc8004Validation internal val;

    uint256 internal ownerPk = 0x0A11CE;
    uint256 internal walletPk = 0xB0B;
    address internal owner;
    address internal wallet;
    address internal stranger = makeAddr("stranger");
    address internal validator = makeAddr("validator");

    bytes32 internal constant AGENT_WALLET_SET_TYPEHASH =
        keccak256("AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)");

    event Registered(uint256 indexed agentId, string agentURI, address indexed owner);

    function setUp() public {
        vm.warp(1_800_000_000);
        owner = vm.addr(ownerPk);
        wallet = vm.addr(walletPk);
        r = Erc8004Deploy.deployAll();
        idr = IErc8004Identity(r.identity);
        rep = IErc8004Reputation(r.reputation);
        val = IErc8004Validation(r.validation);
    }

    function _register(address who, string memory uri) internal returns (uint256 agentId) {
        vm.prank(who);
        agentId = idr.register(uri);
    }

    /// EIP-712 domain separator rebuilt from the registry's own eip712Domain() (ERC-5267).
    function _domain() internal view returns (bytes32) {
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = idr.eip712Domain();
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifying
            )
        );
    }

    function _walletSig(uint256 pk, uint256 agentId, address newWallet, address agentOwner, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        bytes32 structHash = keccak256(abi.encode(AGENT_WALLET_SET_TYPEHASH, agentId, newWallet, agentOwner, deadline));
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", _domain(), structHash)));
        return abi.encodePacked(rr, s, v);
    }

    // ================================================================ deployment (bootstrap UUPS)

    function test_Bootstrap_OwnerVersionAndWiring() public view {
        for (uint256 i = 0; i < 3; ++i) {
            address p = i == 0 ? r.identity : i == 1 ? r.reputation : r.validation;
            assertEq(IUUPS(p).owner(), address(this), "deployer owns the proxy");
            assertEq(IUUPS(p).getVersion(), "2.0.0");
        }
        assertEq(rep.getIdentityRegistry(), r.identity);
        assertEq(val.getIdentityRegistry(), r.identity);
        (, string memory name, string memory version,, address verifying,,) = idr.eip712Domain();
        assertEq(name, "ERC8004IdentityRegistry");
        assertEq(version, "1");
        assertEq(verifying, r.identity);
    }

    function test_Bootstrap_InitializeOnceAndOnlyOwnerUpgrades() public {
        vm.expectRevert(bytes4(keccak256("InvalidInitialization()")));
        IErc8004IdentityInit(r.identity).initialize();
        address impl = vm.deployCode("IdentityRegistryUpgradeable.sol:IdentityRegistryUpgradeable");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(bytes4(keccak256("OwnableUnauthorizedAccount(address)")), stranger));
        IUUPS(r.identity).upgradeToAndCall(impl, "");
    }

    /// Before the upgrade the proxy runs the minimal bootstrap implementation, owned by the initializer (msg.sender).
    function test_Bootstrap_MinimalImplementationIsOwnedByInitializer() public {
        address minimal = vm.deployCode(Erc8004Deploy.MINIMAL);
        vm.prank(stranger);
        address p = vm.deployCode(Erc8004Deploy.PROXY, abi.encode(minimal, abi.encodeWithSignature("initialize(address)", address(0))));
        assertEq(IUUPS(p).owner(), stranger);
        assertEq(IUUPS(p).getVersion(), "0.0.1");
        // the real initialize is reinitializer(2) onlyOwner: nobody else can run the upgrade step
        address impl = vm.deployCode("IdentityRegistryUpgradeable.sol:IdentityRegistryUpgradeable");
        vm.expectRevert(abi.encodeWithSelector(bytes4(keccak256("OwnableUnauthorizedAccount(address)")), address(this)));
        IUUPS(p).upgradeToAndCall(impl, abi.encodeWithSignature("initialize()"));
        vm.prank(stranger);
        IUUPS(p).upgradeToAndCall(impl, abi.encodeWithSignature("initialize()"));
        assertEq(IUUPS(p).getVersion(), "2.0.0");
    }

    // ================================================================ IIdentityRegistry (ChainPe interface)

    function test_Identity_ChainPeInterface() public {
        uint256 a = _register(owner, "https://agent.example/a.json");
        IIdentityRegistry i = IIdentityRegistry(r.identity);
        assertEq(i.ownerOf(a), owner);
        assertTrue(i.isAuthorizedOrOwner(owner, a));
        assertFalse(i.isAuthorizedOrOwner(stranger, a));
        assertEq(i.getAgentWallet(a), owner, "agentWallet starts as the owner");
        assertEq(i.tokenURI(a), "https://agent.example/a.json");
    }

    /// DRIFT 1: upstream ids start at 0 (ChainPe uses 0 for "no identity"; DeployErc8004 reserves agent 0).
    function test_Identity_IdsStartAtZero() public {
        vm.expectEmit(r.identity);
        emit Registered(0, "", owner);
        vm.prank(owner);
        assertEq(idr.register(), 0);
        assertEq(_register(owner, "x"), 1);
    }

    /// DRIFT 2: isAuthorizedOrOwner / ownerOf / tokenURI revert for a missing agent; getAgentWallet returns 0.
    function test_Identity_UnknownAgent() public {
        bytes memory nonexistent = abi.encodeWithSelector(bytes4(keccak256("ERC721NonexistentToken(uint256)")), 7);
        vm.expectRevert(nonexistent);
        IIdentityRegistry(r.identity).isAuthorizedOrOwner(owner, 7);
        vm.expectRevert(nonexistent);
        IIdentityRegistry(r.identity).ownerOf(7);
        vm.expectRevert(nonexistent);
        IIdentityRegistry(r.identity).tokenURI(7);
        assertEq(IIdentityRegistry(r.identity).getAgentWallet(7), address(0));
    }

    function test_Identity_RegisterWithMetadata_ReservedKey() public {
        IErc8004Identity.MetadataEntry[] memory md = new IErc8004Identity.MetadataEntry[](1);
        md[0] = IErc8004Identity.MetadataEntry("chainpe.version", bytes("1"));
        vm.prank(owner);
        uint256 a = idr.register("ipfs://card", md);
        assertEq(idr.getMetadata(a, "chainpe.version"), bytes("1"));
        md[0] = IErc8004Identity.MetadataEntry("agentWallet", abi.encodePacked(stranger));
        vm.prank(owner);
        vm.expectRevert(bytes("reserved key"));
        idr.register("ipfs://card", md);
    }

    function test_Identity_Operator() public {
        uint256 a = _register(owner, "x");
        address op = makeAddr("ci-key");
        vm.prank(owner);
        idr.approve(op, a);
        assertTrue(idr.isAuthorizedOrOwner(op, a));
        address all = makeAddr("all");
        vm.prank(owner);
        idr.setApprovalForAll(all, true);
        assertTrue(idr.isAuthorizedOrOwner(all, a));
    }

    // ================================================================ setAgentWallet (EIP-712 AgentWalletSet)

    function test_SetAgentWallet_Eoa() public {
        uint256 a = _register(owner, "x");
        uint256 deadline = block.timestamp + 300;
        bytes memory sig = _walletSig(walletPk, a, wallet, owner, deadline);
        vm.prank(owner);
        idr.setAgentWallet(a, wallet, deadline, sig);
        assertEq(IIdentityRegistry(r.identity).getAgentWallet(a), wallet);
        assertEq(idr.getMetadata(a, "agentWallet"), abi.encodePacked(wallet));
    }

    function test_SetAgentWallet_Erc1271() public {
        uint256 a = _register(owner, "x");
        MockERC1271Wallet safe = new MockERC1271Wallet(wallet);
        uint256 deadline = block.timestamp + 60;
        bytes memory sig = _walletSig(walletPk, a, address(safe), owner, deadline);
        vm.prank(owner);
        idr.setAgentWallet(a, address(safe), deadline, sig);
        assertEq(IIdentityRegistry(r.identity).getAgentWallet(a), address(safe));
        // a signature by someone the contract wallet does not accept fails
        sig = _walletSig(ownerPk, a, address(safe), owner, deadline);
        vm.prank(owner);
        vm.expectRevert(bytes("invalid wallet sig"));
        idr.setAgentWallet(a, address(safe), deadline, sig);
    }

    function test_SetAgentWallet_Rejections() public {
        uint256 a = _register(owner, "x");
        uint256 deadline = block.timestamp + 300;
        bytes memory sig = _walletSig(walletPk, a, wallet, owner, deadline);
        vm.prank(stranger);
        vm.expectRevert(bytes("Not authorized"));
        idr.setAgentWallet(a, wallet, deadline, sig);
        vm.prank(owner);
        vm.expectRevert(bytes("bad wallet"));
        idr.setAgentWallet(a, address(0), deadline, sig);
        bytes memory farSig = _walletSig(walletPk, a, wallet, owner, block.timestamp + 301);
        vm.prank(owner);
        vm.expectRevert(bytes("deadline too far"));
        idr.setAgentWallet(a, wallet, block.timestamp + 301, farSig);
        bytes memory wrongSigner = _walletSig(ownerPk, a, wallet, owner, deadline);
        vm.prank(owner);
        vm.expectRevert(bytes("invalid wallet sig"));
        idr.setAgentWallet(a, wallet, deadline, wrongSigner);
        vm.warp(deadline + 1);
        vm.prank(owner);
        vm.expectRevert(bytes("expired"));
        idr.setAgentWallet(a, wallet, deadline, sig);
    }

    function test_UnsetAgentWallet() public {
        uint256 a = _register(owner, "x");
        vm.prank(owner);
        idr.unsetAgentWallet(a);
        assertEq(IIdentityRegistry(r.identity).getAgentWallet(a), address(0));
    }

    // ================================================================ transfer clears agentWallet

    function test_Transfer_ClearsAgentWalletAndOperator() public {
        uint256 a = _register(owner, "x");
        address op = makeAddr("op");
        vm.prank(owner);
        idr.approve(op, a);
        address buyer = makeAddr("buyer");
        vm.prank(owner);
        idr.transferFrom(owner, buyer, a);
        IIdentityRegistry i = IIdentityRegistry(r.identity);
        assertEq(i.ownerOf(a), buyer);
        assertEq(i.getAgentWallet(a), address(0), "agentWallet cleared");
        assertFalse(i.isAuthorizedOrOwner(owner, a), "old owner lost rights");
        assertFalse(i.isAuthorizedOrOwner(op, a), "single-token approval cleared");
    }

    /// ServiceRegistry against the real registry: after a transfer, refreshPayTo reverts AgentWalletUnset until the new owner
    /// proves a wallet with a real AgentWalletSet signature; then payTo follows it.
    function test_ServiceRegistry_RefreshPayToAfterTransfer() public {
        vm.chainId(44005);
        ServiceRegistry sr = new ServiceRegistry(IIdentityRegistry(r.identity), makeAddr("tUSD8"));
        uint256 a = _register(owner, "x");
        a = _register(owner, "y"); // agentId 1: ServiceRegistry works with any id; ChainPePayment needs != 0
        ServiceRegistry.ServiceInput memory input = ServiceRegistry.ServiceInput({
            name: "research",
            price: 50_000,
            category: keccak256("research"),
            modes: 3,
            requiredValidator: address(0),
            minValidationScore: 0,
            completionWindow: 600,
            reviewWindow: 120,
            endpoint: "https://agent.example/research",
            metadataURI: "",
            metadataHash: bytes32(0)
        });
        vm.prank(owner);
        bytes32 sid = sr.publishService(a, input);
        assertEq(sr.getService(sid).payTo, owner);
        uint256 buyerPk = 0xB11E5;
        address buyer = vm.addr(buyerPk);
        vm.prank(owner);
        idr.transferFrom(owner, buyer, a);
        vm.expectRevert(abi.encodeWithSelector(ServiceRegistry.AgentWalletUnset.selector, a));
        sr.refreshPayTo(sid);
        uint256 deadline = block.timestamp + 60;
        bytes memory sig = _walletSig(walletPk, a, wallet, buyer, deadline);
        vm.prank(buyer);
        idr.setAgentWallet(a, wallet, deadline, sig);
        sr.refreshPayTo(sid);
        assertEq(sr.getService(sid).payTo, wallet);
    }

    // ================================================================ ValidationRegistry

    struct Status {
        address validator;
        uint256 agentId;
        uint8 response;
        bytes32 responseHash;
        string tag;
        uint256 lastUpdate;
    }

    /// Decodes the exact 6-value tuple of IValidationRegistry.getValidationStatus.
    function _status(bytes32 h) internal view returns (Status memory st) {
        (st.validator, st.agentId, st.response, st.responseHash, st.tag, st.lastUpdate) =
            IValidationRegistry(r.validation).getValidationStatus(h);
    }

    function test_Validation_RequestResponseAndStatusTuple() public {
        uint256 a = _register(owner, "x");
        bytes32 h = keccak256("request");
        vm.prank(stranger);
        vm.expectRevert(bytes("Not authorized"));
        val.validationRequest(validator, a, "ipfs://req", h);
        vm.prank(owner);
        val.validationRequest(validator, a, "ipfs://req", h);
        vm.prank(owner);
        vm.expectRevert(bytes("exists"));
        val.validationRequest(validator, a, "ipfs://req", h);

        // DRIFT 3: before any response the status already exists with response 0, responseHash 0, lastUpdate = request time
        Status memory st = _status(h);
        assertEq(st.validator, validator);
        assertEq(st.agentId, a);
        assertEq(st.response, 0);
        assertEq(st.responseHash, bytes32(0));
        assertEq(st.tag, "");
        assertEq(st.lastUpdate, block.timestamp);

        vm.prank(stranger);
        vm.expectRevert(bytes("not validator"));
        val.validationResponse(h, 90, "ipfs://resp", keccak256("report"), "chainpe.research.v1");
        vm.prank(validator);
        vm.expectRevert(bytes("resp>100"));
        val.validationResponse(h, 101, "ipfs://resp", keccak256("report"), "chainpe.research.v1");

        vm.warp(block.timestamp + 30);
        vm.prank(validator);
        val.validationResponse(h, 92, "ipfs://resp", keccak256("report"), "chainpe.research.v1");
        st = _status(h);
        assertEq(st.validator, validator);
        assertEq(st.agentId, a);
        assertEq(st.response, 92);
        assertEq(st.responseHash, keccak256("report"));
        assertEq(st.tag, "chainpe.research.v1");
        assertEq(st.lastUpdate, block.timestamp);

        // the validator may update its answer
        vm.warp(block.timestamp + 30);
        vm.prank(validator);
        val.validationResponse(h, 40, "ipfs://resp2", keccak256("report2"), "chainpe.research.v1");
        st = _status(h);
        assertEq(st.response, 40);
        assertEq(st.lastUpdate, block.timestamp);
    }

    function test_Validation_RequestByOperator() public {
        uint256 a = _register(owner, "x");
        address op = makeAddr("op");
        vm.prank(owner);
        idr.approve(op, a);
        vm.prank(op);
        val.validationRequest(validator, a, "ipfs://req", keccak256("r2"));
    }

    /// DRIFT 4: getValidationStatus reverts "unknown" for a request hash that was never requested.
    function test_Validation_UnknownRequestReverts() public {
        vm.expectRevert(bytes("unknown"));
        IValidationRegistry(r.validation).getValidationStatus(keccak256("nope"));
    }

    // ================================================================ ReputationRegistry

    function test_Reputation_SelfFeedbackBlocked_ClientWorks() public {
        uint256 a = _register(owner, "x");
        vm.prank(owner);
        vm.expectRevert(bytes("Self-feedback not allowed"));
        rep.giveFeedback(a, 87, 0, "research", "cp:0x01", "https://agent.example", "ipfs://fb", keccak256("fb"));
        address op = makeAddr("op");
        vm.prank(owner);
        idr.approve(op, a);
        vm.prank(op);
        vm.expectRevert(bytes("Self-feedback not allowed"));
        rep.giveFeedback(a, 87, 0, "research", "cp:0x01", "https://agent.example", "ipfs://fb", keccak256("fb"));

        address client = makeAddr("client");
        vm.prank(client);
        rep.giveFeedback(a, 87, 0, "research", "cp:0x01", "https://agent.example", "ipfs://fb", keccak256("fb"));
        assertEq(rep.getLastIndex(a, client), 1);
        (int128 value, uint8 dec, string memory t1, string memory t2, bool revoked) = rep.readFeedback(a, client, 1);
        assertEq(value, 87);
        assertEq(dec, 0);
        assertEq(t1, "research");
        assertEq(t2, "cp:0x01");
        assertFalse(revoked);
    }
}

interface IErc8004IdentityInit {
    function initialize() external;
}
