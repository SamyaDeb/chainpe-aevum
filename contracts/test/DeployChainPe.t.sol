// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployChainPe, IChainPeRoles} from "../script/DeployChainPe.s.sol";
import {MockFiatToken} from "./mocks/MockFiatToken.sol";
import {Erc8004Deploy, Erc8004Registries} from "./utils/Erc8004.sol";

/// the deploy script refuses shared role holders (except ALLOW_SHARED_ROLES on the local chain), requires PAUSER and ARBITER
/// off the local chain, leaves the admin without PAUSER_ROLE when a separate pauser is set, wires the policy, and registers model v2
/// when its spec hash is given.
contract DeployChainPeTest is Test {
    DeployChainPe internal script;
    DeployChainPe.Config internal c;
    address internal deployer;
    address internal pauser = makeAddr("pauser");
    address internal arbiter = makeAddr("arbiter");
    address internal scorer = makeAddr("scorer");
    bytes32 internal constant V1 = keccak256("model-v1");
    bytes32 internal constant V2 = keccak256("model-v2");

    function setUp() public {
        vm.chainId(44005);
        Erc8004Registries memory reg = Erc8004Deploy.deployAll();
        MockFiatToken token = new MockFiatToken();
        script = new DeployChainPe();
        c = DeployChainPe.Config({
            token: address(token),
            identity: reg.identity,
            validation: reg.validation,
            pauser: pauser,
            arbiter: arbiter,
            scorer: scorer,
            specHash: V1,
            specHashV2: bytes32(0),
            allowSharedRoles: false
        });
        (, deployer,) = vm.readCallers();
    }

    /// A revert inside the script's broadcast leaves the broadcast active in the test VM: stop it so the next deploy can start one.
    function _expectFail(string memory reason) internal {
        vm.expectRevert(bytes(reason));
        script.deploy(c);
        try vm.stopBroadcast() {} catch {}
    }

    function test_FourDistinctRoles_AdminIsNotPauser() public {
        c.specHashV2 = V2;
        DeployChainPe.Result memory r = script.deploy(c);
        bytes32 pr = r.payment.PAUSER_ROLE();
        bytes32 admin = r.payment.DEFAULT_ADMIN_ROLE();
        address[4] memory pausable =
            [address(r.serviceRegistry), address(r.payment), address(r.escrow), address(r.policy)];
        for (uint256 k = 0; k < pausable.length; ++k) {
            IChainPeRoles a = IChainPeRoles(pausable[k]);
            assertTrue(a.hasRole(pr, pauser), "pauser");
            assertFalse(a.hasRole(pr, deployer), "admin renounced PAUSER_ROLE");
            assertTrue(a.hasRole(admin, deployer), "admin");
        }
        assertTrue(r.escrow.hasRole(r.escrow.ARBITER_ROLE(), arbiter));
        assertFalse(r.escrow.hasRole(r.escrow.ARBITER_ROLE(), deployer));
        assertTrue(r.trust.hasRole(r.trust.SCORER_ROLE(), scorer));
        assertEq(r.trust.modelSpecHash(1), V1);
        assertEq(r.trust.modelSpecHash(2), V2);
        assertEq(r.payment.policyContract(), address(r.policy));
        assertEq(r.escrow.policyContract(), address(r.policy));
        assertEq(r.pauser, pauser);
        assertEq(r.arbiter, arbiter);
    }

    function test_NoModelV2_WhenUnset() public {
        DeployChainPe.Result memory r = script.deploy(c);
        assertEq(r.trust.modelSpecHash(2), bytes32(0));
    }

    function test_RefusesSharedRoles() public {
        string memory err = "DeployChainPe: ADMIN, PAUSER, ARBITER and SCORER must be four distinct addresses";
        c.pauser = arbiter;
        _expectFail(err);
        c.pauser = deployer;
        _expectFail(err);
        c.pauser = pauser;
        c.arbiter = scorer;
        _expectFail(err);
        c.arbiter = deployer;
        _expectFail(err);
        c.arbiter = arbiter;
        c.scorer = pauser;
        _expectFail(err);
    }

    function test_PauserAndArbiterRequiredOffLocal() public {
        c.pauser = address(0);
        _expectFail("DeployChainPe: PAUSER_ADDRESS and ARBITER_ADDRESS are required off the local chain");
        c.pauser = pauser;
        c.arbiter = address(0);
        _expectFail("DeployChainPe: PAUSER_ADDRESS and ARBITER_ADDRESS are required off the local chain");
    }

    function test_AllowSharedRoles_LocalOnly() public {
        c.allowSharedRoles = true;
        _expectFail("DeployChainPe: ALLOW_SHARED_ROLES is for the local chain (31337) only");
        vm.chainId(31337);
        c.pauser = address(0); // local defaults: the deployer
        c.arbiter = address(0);
        DeployChainPe.Result memory r = script.deploy(c);
        assertEq(r.pauser, deployer);
        assertEq(r.arbiter, deployer);
        assertTrue(r.payment.hasRole(r.payment.PAUSER_ROLE(), deployer)); // shared: the admin keeps pausing
        assertTrue(r.escrow.hasRole(r.escrow.ARBITER_ROLE(), deployer));
    }

    function test_LocalWithoutAllowShared_StillDistinct() public {
        vm.chainId(31337);
        c.pauser = address(0);
        _expectFail("DeployChainPe: ADMIN, PAUSER, ARBITER and SCORER must be four distinct addresses");
    }

    function test_ScorerNeverTheAdmin_EvenShared() public {
        vm.chainId(31337);
        c.allowSharedRoles = true;
        c.scorer = deployer;
        _expectFail("DeployChainPe: SCORER_ADDRESS must be a separate key, not the deployer/admin");
    }

    function test_InputChecks() public {
        c.specHashV2 = V1;
        _expectFail("DeployChainPe: TRUST_MODEL_V2_SPEC_HASH equals the v1 hash");
        c.specHashV2 = bytes32(0);
        c.specHash = bytes32(0);
        _expectFail("DeployChainPe: TRUST_MODEL_SPEC_HASH is zero");
        c.specHash = V1;
        c.scorer = address(0);
        _expectFail("DeployChainPe: SCORER_ADDRESS is zero");
    }
}
