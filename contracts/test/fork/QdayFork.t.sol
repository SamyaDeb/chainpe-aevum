// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
import {Test, console2} from "forge-std/Test.sol";
import {DeployChainPe} from "../../script/DeployChainPe.s.sol";
import {ServiceRegistry} from "../../src/ServiceRegistry.sol";

interface IId {
    function register(string calldata) external returns (uint256);
    function ownerOf(uint256) external view returns (address);
    function getAgentWallet(uint256) external view returns (address);
    function isAuthorizedOrOwner(address, uint256) external view returns (bool);
    function setAgentURI(uint256, string calldata) external;
}

interface IBoot {
    function initialize(address) external;
    function upgradeToAndCall(address, bytes calldata) external payable;
    function getIdentityRegistry() external view returns (address);
}

interface IRep {
    function giveFeedback(
        uint256,
        int128,
        uint8,
        string calldata,
        string calldata,
        string calldata,
        string calldata,
        bytes32
    ) external;
    function getSummary(uint256, address[] calldata, string calldata, string calldata)
        external
        view
        returns (uint64, int128, uint8);
}

interface IVal {
    function validationRequest(address, uint256, string calldata, bytes32) external;
    function validationResponse(bytes32, uint8, string calldata, bytes32, string calldata) external;
}

/// @notice ChainPe on the identity registry deployed by the tUSD8 deployer, and a Kernel account on EntryPoint v0.7.
///         Skipped without a fork: forge test --match-contract QdayForkTest --fork-url https://rpc-test.qday.info -vv
contract QdayForkTest is Test {
    modifier onFork() {
        if (block.chainid != 44005) vm.skip(true);
        _;
    }

    address constant ID = 0xF45E7f39Caba1d2055f613970575a7e7069636Be;
    address constant TOKEN = 0x456569838f1d43009A91ebA4263147Afd7233483;

    function _c(bytes memory code) internal returns (address a) {
        assembly { a := create(0, add(code, 32), mload(code)) }
        require(a != address(0), "create");
    }

    function _reg(string memory art) internal returns (address p) {
        address min = _c(vm.getCode("src/vendor/erc8004/HardhatMinimalUUPS.sol:HardhatMinimalUUPS"));
        p = _c(
            abi.encodePacked(vm.getCode("src/vendor/erc8004/ERC1967Proxy.sol:ERC1967Proxy"), abi.encode(min, bytes("")))
        );
        IBoot(p).initialize(ID);
        IBoot(p).upgradeToAndCall(_c(vm.getCode(art)), abi.encodeWithSignature("initialize(address)", ID));
    }

    function test_switch() public onFork {
        address rep = _reg("ReputationRegistryUpgradeable.sol:ReputationRegistryUpgradeable");
        address val = _reg("ValidationRegistryUpgradeable.sol:ValidationRegistryUpgradeable");
        assertEq(IBoot(rep).getIdentityRegistry(), ID);
        assertEq(IBoot(val).getIdentityRegistry(), ID);
        DeployChainPe d = new DeployChainPe();
        DeployChainPe.Result memory r = d.deploy(
            DeployChainPe.Config(
                TOKEN,
                ID,
                val,
                address(0xA1),
                address(0xA2),
                address(0xA3),
                bytes32(uint256(1)),
                bytes32(uint256(2)),
                false
            )
        );
        address prov = makeAddr("prov");
        address cli = makeAddr("cli");
        address v = makeAddr("val");
        vm.prank(prov);
        uint256 id = IId(ID).register("https://example.com/a.json");
        console2.log("agentId", id);
        assertEq(IId(ID).ownerOf(id), prov);
        assertEq(IId(ID).getAgentWallet(id), prov);
        assertTrue(IId(ID).isAuthorizedOrOwner(prov, id));
        ServiceRegistry.ServiceInput memory s;
        s.name = "demo";
        s.price = 10000;
        s.category = keccak256("demo");
        s.modes = 3;
        s.completionWindow = 600;
        s.reviewWindow = 120;
        s.endpoint = "https://example.com/x";
        vm.prank(prov);
        bytes32 sid = r.serviceRegistry.publishService(id, s);
        assertEq(r.serviceRegistry.getService(sid).payTo, prov);
        vm.prank(cli);
        IRep(rep).giveFeedback(id, 90, 0, "a", "b", "", "", bytes32(0));
        address[] memory cs = new address[](1);
        cs[0] = cli;
        (uint64 n, int128 avg,) = IRep(rep).getSummary(id, cs, "", "");
        assertEq(n, 1);
        assertEq(avg, 90);
        vm.prank(prov);
        IVal(val).validationRequest(v, id, "https://example.com", keccak256("q"));
        vm.prank(v);
        IVal(val).validationResponse(keccak256("q"), 95, "", bytes32(0), "t");
        vm.prank(prov); // owner cannot rate itself
        vm.expectRevert();
        IRep(rep).giveFeedback(id, 90, 0, "a", "b", "", "", bytes32(0));
    }

    // A Kernel v3.1 smart account on QDay's EntryPoint v0.7, created and used in one self-bundled operation (no bundler service needed).
    struct PUO {
        address sender;
        uint256 nonce;
        bytes initCode;
        bytes callData;
        bytes32 accountGasLimits;
        uint256 preVerificationGas;
        bytes32 gasFees;
        bytes paymasterAndData;
        bytes signature;
    }

    function test_kernelRegistersAgent() public onFork {
        address EP = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;
        address F = 0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419;
        address EV = 0x845ADb2C711129d4f3966735eD98a9F09fC4cE57;
        (address own, uint256 k) = makeAddrAndKey("smartOwner");
        bytes memory init = abi.encodeWithSignature(
            "initialize(bytes21,address,bytes,bytes,bytes[])",
            bytes21(abi.encodePacked(bytes1(0x01), EV)),
            address(0),
            abi.encodePacked(own),
            bytes(""),
            new bytes[](0)
        );
        (bool ok, bytes memory ret) = F.call(abi.encodeWithSignature("getAddress(bytes,bytes32)", init, bytes32(0)));
        require(ok, "getAddress");
        address acct = abi.decode(ret, (address));
        console2.log("smart account", acct);
        vm.deal(acct, 1 ether);
        PUO[] memory ops = new PUO[](1);
        PUO memory o;
        o.sender = acct;
        (ok, ret) = EP.call(abi.encodeWithSignature("getNonce(address,uint192)", acct, uint192(0)));
        o.nonce = abi.decode(ret, (uint256));
        o.initCode = abi.encodePacked(F, abi.encodeWithSignature("createAccount(bytes,bytes32)", init, bytes32(0)));
        o.callData = abi.encodeWithSignature(
            "execute(bytes32,bytes)",
            bytes32(0),
            abi.encodePacked(ID, uint256(0), abi.encodeWithSignature("register(string)", "https://example.com/s.json"))
        );
        o.accountGasLimits = bytes32((uint256(2_000_000) << 128) | 2_000_000);
        o.preVerificationGas = 100_000;
        o.gasFees = bytes32((uint256(1) << 128) | 100);
        (ok, ret) = EP.call(
            abi.encodeWithSignature(
                "getUserOpHash((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes))", o
            )
        );
        bytes32 h = abi.decode(ret, (bytes32));
        (uint8 v, bytes32 r_, bytes32 s_) =
            vm.sign(k, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h)));
        o.signature = abi.encodePacked(r_, s_, v);
        ops[0] = o;
        address b = makeAddr("ourRelayer");
        vm.deal(b, 1 ether);
        vm.recordLogs();
        vm.prank(b, b);
        (ok, ret) = EP.call(
            abi.encodeWithSignature(
                "handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)", ops, b
            )
        );
        if (!ok) console2.logBytes(ret);
        require(ok, "handleOps");
        (, ret) = ID.call(abi.encodeWithSignature("balanceOf(address)", acct));
        assertEq(abi.decode(ret, (uint256)), 1);
    }
}
