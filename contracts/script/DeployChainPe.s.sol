// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {AgentPaymentEscrow} from "../src/AgentPaymentEscrow.sol";
import {ChainPePayment} from "../src/ChainPePayment.sol";
import {PaymentPolicy} from "../src/PaymentPolicy.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {TrustScoreRegistry} from "../src/TrustScoreRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IValidationRegistry} from "../src/interfaces/IValidationRegistry.sol";

/// ServiceRegistry, ChainPePayment, AgentPaymentEscrow, TrustScoreRegistry and PaymentPolicy against the
/// ERC-8004 registries deployed by DeployErc8004 (steps 4–10), roles with FOUR DISTINCT holders:
/// DEFAULT_ADMIN_ROLE: the deployer (the admin; Safe hand-over is a later task). It renounces PAUSER_ROLE once the pauser has it.
///   PAUSER_ROLE: PAUSER_ADDRESS on ServiceRegistry, ChainPePayment, AgentPaymentEscrow and PaymentPolicy
///   ARBITER_ROLE: ARBITER_ADDRESS (dispute desk) on the escrow
///   SCORER_ROLE: SCORER_ADDRESS (trust-scoring service key) on the TrustScoreRegistry; never the deployer/admin
/// PAUSER_ADDRESS and ARBITER_ADDRESS are required off the local chain. The script refuses if any two of admin/pauser/arbiter/scorer are
/// equal, unless ALLOW_SHARED_ROLES=1 on chain 31337 (local tests: pauser and arbiter then default to the deployer).
/// Trust models: registerModel(1, TRUST_MODEL_SPEC_HASH) and, when TRUST_MODEL_V2_SPEC_HASH is set, registerModel(2, …):
/// the keccak256 of the canonical packages/trust-engine/models/v<N>.json (`npx tsx -e "…specHash(MODEL_V1)"`, postcheck re-derives it).
/// PaymentPolicy becomes the trusted payer on both payment contracts (setPolicyContract).
///
/// Every address is passed in by the caller: the token from packages/shared, the registries from the deployment file written by
/// write-deployment.mjs --stage erc8004 (never typed here):
///   CHAINPE_TOKEN_ADDRESS=… CHAINPE_IDENTITY_REGISTRY_ADDRESS=… CHAINPE_VALIDATION_REGISTRY_ADDRESS=… \
///   PAUSER_ADDRESS=… ARBITER_ADDRESS=… SCORER_ADDRESS=… TRUST_MODEL_SPEC_HASH=0x… [TRUST_MODEL_V2_SPEC_HASH=0x…] \
///   forge script script/DeployChainPe.s.sol --rpc-url $AEVUM_RPC_URL --account <keystore name> --broadcast --slow
/// Then: node script/write-deployment.mjs --network aevum-testnet --stage full; tsx script/postcheck.ts
contract DeployChainPe is Script {
    string internal constant ERC8004_VERSION = "2.0.0";
    uint256 internal constant LOCAL_CHAIN_ID = 31337;

    struct Result {
        ServiceRegistry serviceRegistry;
        ChainPePayment payment;
        AgentPaymentEscrow escrow;
        address pauser;
        address arbiter;
        TrustScoreRegistry trust;
        address scorer;
        PaymentPolicy policy; // M5. Appended last: write-deployment.mjs reads the returned addresses in this order
    }

    /// Everything run() reads from the environment (tests call deploy() with it directly).
    struct Config {
        address token;
        address identity;
        address validation;
        address pauser; // 0 = the deployer (local chain + allowSharedRoles only)
        address arbiter; // idem
        address scorer;
        bytes32 specHash; // model v1
        bytes32 specHashV2; // 0 = do not register v2
        bool allowSharedRoles; // ALLOW_SHARED_ROLES=1, chain 31337 only
    }

    /// The return value must stay named `r`: write-deployment.mjs reads `returns.r` from the broadcast file.
    function run() external returns (Result memory r) {
        r = deploy(
            Config({
                token: vm.envAddress("CHAINPE_TOKEN_ADDRESS"),
                identity: vm.envAddress("CHAINPE_IDENTITY_REGISTRY_ADDRESS"),
                validation: vm.envAddress("CHAINPE_VALIDATION_REGISTRY_ADDRESS"),
                pauser: vm.envOr("PAUSER_ADDRESS", address(0)),
                arbiter: vm.envOr("ARBITER_ADDRESS", address(0)),
                scorer: vm.envAddress("SCORER_ADDRESS"),
                specHash: vm.envBytes32("TRUST_MODEL_SPEC_HASH"),
                specHashV2: vm.envOr("TRUST_MODEL_V2_SPEC_HASH", bytes32(0)),
                allowSharedRoles: vm.envOr("ALLOW_SHARED_ROLES", false)
            })
        );
    }

    function deploy(Config memory c) public returns (Result memory r) {
        require(c.scorer != address(0), "DeployChainPe: SCORER_ADDRESS is zero");
        require(c.specHash != bytes32(0), "DeployChainPe: TRUST_MODEL_SPEC_HASH is zero");
        require(c.specHashV2 != c.specHash, "DeployChainPe: TRUST_MODEL_V2_SPEC_HASH equals the v1 hash");
        require(c.token.code.length > 0, "DeployChainPe: no code at the token address");
        require(IERC20Metadata(c.token).decimals() == 6, "DeployChainPe: token decimals != 6");
        // the real ERC-8004 registries (not the M1 temporary identity): version and wiring
        require(_isVersion(c.identity), "DeployChainPe: identity is not the ERC-8004 registry 2.0.0");
        require(_isVersion(c.validation), "DeployChainPe: validation is not the ERC-8004 registry 2.0.0");
        require(IWired(c.validation).getIdentityRegistry() == c.identity, "DeployChainPe: validation -> other identity");
        bool local = block.chainid == LOCAL_CHAIN_ID;
        require(!c.allowSharedRoles || local, "DeployChainPe: ALLOW_SHARED_ROLES is for the local chain (31337) only");
        require(
            local || (c.pauser != address(0) && c.arbiter != address(0)),
            "DeployChainPe: PAUSER_ADDRESS and ARBITER_ADDRESS are required off the local chain"
        );

        // the broadcaster is the loaded wallet (--account / --keystore / --sender); tx.origin is NOT it without --sender, so read it
        // inside the broadcast. A failing role check reverts the simulation: nothing is sent.
        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        r.pauser = c.pauser == address(0) ? deployer : c.pauser;
        r.arbiter = c.arbiter == address(0) ? deployer : c.arbiter;
        r.scorer = c.scorer;
        require(r.scorer != deployer, "DeployChainPe: SCORER_ADDRESS must be a separate key, not the deployer/admin");
        require(
            c.allowSharedRoles || _distinct([deployer, r.pauser, r.arbiter, r.scorer]),
            "DeployChainPe: ADMIN, PAUSER, ARBITER and SCORER must be four distinct addresses"
        );
        r.trust = new TrustScoreRegistry();
        r.serviceRegistry = new ServiceRegistry(IIdentityRegistry(c.identity), c.token);
        r.payment = new ChainPePayment(IERC20(c.token), r.serviceRegistry, IIdentityRegistry(c.identity));
        r.escrow = new AgentPaymentEscrow(
            IERC20(c.token), r.serviceRegistry, IIdentityRegistry(c.identity), IValidationRegistry(c.validation)
        );
        // step 8: PaymentPolicy(token, payment, escrow, serviceRegistry, trustRegistry, identity); its constructor checks the wiring
        r.policy = new PaymentPolicy(
            IERC20(c.token), r.payment, r.escrow, r.serviceRegistry, r.trust, IIdentityRegistry(c.identity)
        );
        // the policy pays for the agents its sessions bind; set once on both targets
        r.payment.setPolicyContract(address(r.policy));
        r.escrow.setPolicyContract(address(r.policy));
        if (r.pauser != deployer) {
            address[4] memory pausable =
                [address(r.serviceRegistry), address(r.payment), address(r.escrow), address(r.policy)];
            bytes32 pauserRole = r.serviceRegistry.PAUSER_ROLE();
            for (uint256 k = 0; k < pausable.length; ++k) {
                IChainPeRoles(pausable[k]).grantRole(pauserRole, r.pauser);
                IChainPeRoles(pausable[k]).renounceRole(pauserRole, deployer); // the admin is not a pauser
            }
        }
        r.escrow.grantRole(r.escrow.ARBITER_ROLE(), r.arbiter);
        r.trust.registerModel(1, c.specHash);
        if (c.specHashV2 != bytes32(0)) r.trust.registerModel(2, c.specHashV2);
        r.trust.grantRole(r.trust.SCORER_ROLE(), r.scorer);
        vm.stopBroadcast();

        console2.log("ServiceRegistry:", address(r.serviceRegistry));
        console2.log("ChainPePayment:", address(r.payment));
        console2.log("AgentPaymentEscrow:", address(r.escrow));
        console2.log("TrustScoreRegistry:", address(r.trust));
        console2.log("PaymentPolicy:", address(r.policy));
        console2.log("role admin (deployer):", deployer);
        console2.log("role pauser:", r.pauser);
        console2.log("role arbiter:", r.arbiter);
        console2.log("role scorer:", r.scorer);
        console2.log("trust model v1 spec hash:");
        console2.logBytes32(c.specHash);
        if (c.specHashV2 != bytes32(0)) {
            console2.log("trust model v2 spec hash:");
            console2.logBytes32(c.specHashV2);
        }
        if (c.allowSharedRoles) console2.log("WARNING: ALLOW_SHARED_ROLES=1 (local only): role holders may be shared");
    }

    function _distinct(address[4] memory a) internal pure returns (bool) {
        for (uint256 i = 0; i < a.length; ++i) {
            for (uint256 j = i + 1; j < a.length; ++j) {
                if (a[i] == a[j]) return false;
            }
        }
        return true;
    }

    function _isVersion(address a) internal view returns (bool) {
        if (a.code.length == 0) return false;
        try IWired(a).getVersion() returns (string memory v) {
            return keccak256(bytes(v)) == keccak256(bytes(ERC8004_VERSION));
        } catch {
            return false;
        }
    }
}

interface IWired {
    function getVersion() external view returns (string memory);
    function getIdentityRegistry() external view returns (address);
}

interface IChainPeRoles {
    function hasRole(bytes32 role, address account) external view returns (bool);
    function grantRole(bytes32 role, address account) external;
    function renounceRole(bytes32 role, address callerConfirmation) external;
}
