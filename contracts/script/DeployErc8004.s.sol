// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";

/// deploy the vendored, unmodified ERC-8004 reference registries (contracts/src/vendor/erc8004/, upstream commit in scripts/erc8004-upstream.json)
/// with the upstream bootstrap pattern, through the Arachnid CREATE2 deployer:
///
///   minimal  = CREATE2(HardhatMinimalUUPS)                      salt "<prefix>.minimal-uups"
///   for name in identity, reputation, validation:
///     proxy  = CREATE2(ERC1967Proxy(minimal, ""))               salt "<prefix>.<name>"
///     proxy.initialize(identity or 0)                           (HardhatMinimalUUPS: owner = msg.sender = the deployer)
///     impl   = CREATE2(<Name>RegistryUpgradeable)               salt "<prefix>.<name>.impl"
///     proxy.upgradeToAndCall(impl, initialize(...))             (upstream initialize is reinitializer(2) onlyOwner)
/// identity.register(...) -> agentId 0, transferred to 0x…dEaD (ChainPe uses agentId 0 for "no identity")
///
/// prefix = "chainpe-aevum.erc8004.<CHAINPE_ERC8004_SALT_VERSION or v1>", salt = keccak256(bytes(prefix + "." + name)).
/// The proxy is created with empty init data because, under CREATE2, its constructor runs from the factory (which would become
/// the owner). The deployer initializes it in the next tx. If someone front-runs that call the script stops at initialize
/// (InvalidInitialization) or at the owner check; re-run with CHAINPE_ERC8004_SALT_VERSION=v2.
///
/// existing identity registry: with CHAINPE_EXISTING_IDENTITY_REGISTRY set (from packages/shared
/// getNetwork(...).infra.identityRegistry), only reputation and validation are deployed and connected to it. The script sends nothing
/// to that registry: agent 0 there belongs to its deployer and is not parked. Its getVersion() must be 2.0.0. Use a new
/// CHAINPE_ERC8004_SALT_VERSION, because the proxies of the first deployment already occupy the v1 salts.
///
/// The factory address is passed in by the caller from packages/shared (getNetwork(...).infra.create2Deployer, never typed here):
///   CHAINPE_CREATE2_DEPLOYER=<from packages/shared> forge script script/DeployErc8004.s.sol \
///     --rpc-url $AEVUM_RPC_URL --account <keystore name> --broadcast --slow
/// Then: node script/write-deployment.mjs --network aevum-testnet --full (after DeployChainPe)
contract DeployErc8004 is Script {
    string internal constant MINIMAL = "src/vendor/erc8004/HardhatMinimalUUPS.sol:HardhatMinimalUUPS";
    string internal constant PROXY = "src/vendor/erc8004/ERC1967Proxy.sol:ERC1967Proxy";
    string internal constant IDENTITY = "src/vendor/erc8004/IdentityRegistryUpgradeable.sol:IdentityRegistryUpgradeable";
    string internal constant REPUTATION =
        "src/vendor/erc8004/ReputationRegistryUpgradeable.sol:ReputationRegistryUpgradeable";
    string internal constant VALIDATION =
        "src/vendor/erc8004/ValidationRegistryUpgradeable.sol:ValidationRegistryUpgradeable";

    /// Where agentId 0 is parked (a conventional burn address: nobody holds its key).
    address internal constant RESERVED_AGENT_OWNER = 0x000000000000000000000000000000000000dEaD;
    string internal constant RESERVED_AGENT_URI = "chainpe:reserved-agent-0";
    string internal constant EXPECTED_VERSION = "2.0.0";
    bytes32 internal constant IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    struct Registry {
        address proxy;
        address implementation;
    }

    struct Result {
        address minimal;
        Registry identity;
        Registry reputation;
        Registry validation;
    }

    address internal factory;
    string internal prefix;

    function saltOf(string memory name) public view returns (bytes32) {
        return keccak256(bytes(string.concat(prefix, ".", name)));
    }

    function run() external returns (Result memory r) {
        return deploy(
            vm.envAddress("CHAINPE_CREATE2_DEPLOYER"),
            vm.envOr("CHAINPE_ERC8004_SALT_VERSION", string("v1")),
            vm.envOr("CHAINPE_EXISTING_IDENTITY_REGISTRY", address(0))
        );
    }

    /// @param existingIdentity address(0): deploy our own identity registry; otherwise use that one and leave it untouched
    function deploy(address create2Factory, string memory saltVersion, address existingIdentity)
        public
        returns (Result memory r)
    {
        factory = create2Factory;
        require(factory.code.length > 0, "DeployErc8004: no CREATE2 deployer code at CHAINPE_CREATE2_DEPLOYER");
        prefix = string.concat("chainpe-aevum.erc8004.", saltVersion);
        bool existing = existingIdentity != address(0);
        if (existing) {
            require(existingIdentity.code.length > 0, "DeployErc8004: no code at CHAINPE_EXISTING_IDENTITY_REGISTRY");
            _requireVersion(existingIdentity);
            r.identity = Registry(existingIdentity, _implementationOf(existingIdentity));
            require(r.identity.implementation.code.length > 0, "DeployErc8004: existing identity is not an ERC-1967 proxy");
        }

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        r.minimal = _create2("minimal-uups", vm.getCode(MINIMAL), true);
        if (!existing) {
            r.identity = _registry("identity", IDENTITY, r.minimal, address(0), abi.encodeWithSignature("initialize()"));
        }
        bytes memory initWithIdentity = abi.encodeWithSignature("initialize(address)", r.identity.proxy);
        r.reputation = _registry("reputation", REPUTATION, r.minimal, r.identity.proxy, initWithIdentity);
        r.validation = _registry("validation", VALIDATION, r.minimal, r.identity.proxy, initWithIdentity);

        if (!existing) {
            // agentId 0 is reserved (upstream ids start at 0; ChainPe uses 0 for "no identity")
            uint256 zero = IIdentity(r.identity.proxy).register(RESERVED_AGENT_URI);
            require(zero == 0, "DeployErc8004: identity registry already has agents (agentId 0 not reserved)");
            IIdentity(r.identity.proxy).transferFrom(deployer, RESERVED_AGENT_OWNER, 0);
        }
        vm.stopBroadcast();

        _postcheck(r, deployer, existing);
        console2.log("salt prefix:", prefix);
        console2.log("HardhatMinimalUUPS (bootstrap):", r.minimal);
        console2.log(existing ? "IdentityRegistry proxy (existing, not ours):" : "IdentityRegistry proxy:", r.identity.proxy);
        console2.log("IdentityRegistry impl:", r.identity.implementation);
        console2.log("ReputationRegistry proxy:", r.reputation.proxy, "impl:", r.reputation.implementation);
        console2.log("ValidationRegistry proxy:", r.validation.proxy, "impl:", r.validation.implementation);
        console2.log("owner (UUPS upgrade power):", deployer);
    }

    function _requireVersion(address registry) internal view {
        require(
            keccak256(bytes(IBootstrap(registry).getVersion())) == keccak256(bytes(EXPECTED_VERSION)),
            "DeployErc8004: unexpected getVersion()"
        );
    }

    function _implementationOf(address proxy) internal view returns (address) {
        return address(uint160(uint256(vm.load(proxy, IMPL_SLOT))));
    }

    function _registry(string memory name, string memory artifact, address minimal, address identity, bytes memory init)
        internal
        returns (Registry memory reg)
    {
        reg.proxy = _create2(name, abi.encodePacked(vm.getCode(PROXY), abi.encode(minimal, bytes(""))), false);
        IBootstrap(reg.proxy).initialize(identity);
        reg.implementation = _create2(string.concat(name, ".impl"), vm.getCode(artifact), true);
        IBootstrap(reg.proxy).upgradeToAndCall(reg.implementation, init);
    }

    /// CREATE2 through the factory: calldata = salt ++ initCode, returns the 20-byte address. Implementations (reusable,
    /// stateless) are reused if already there; a proxy must be new.
    function _create2(string memory name, bytes memory initCode, bool reuse) internal returns (address addr) {
        bytes32 salt = saltOf(name);
        addr = vm.computeCreate2Address(salt, keccak256(initCode), factory);
        if (addr.code.length > 0) {
            require(reuse, string.concat("DeployErc8004: ", name, " already deployed; bump CHAINPE_ERC8004_SALT_VERSION"));
            return addr;
        }
        (bool ok, bytes memory ret) = factory.call(abi.encodePacked(salt, initCode));
        // The 0x4e59… factory returns the 20-byte address; `ret.length == 20` is checked first (short-circuit), so the
        // bytes -> bytes20 cast cannot truncate or pad.
        // forge-lint: disable-next-line(unsafe-typecast)
        require(ok && ret.length == 20 && address(bytes20(ret)) == addr, string.concat("DeployErc8004: CREATE2 failed: ", name));
    }

    function _postcheck(Result memory r, address deployer, bool existing) internal view {
        Registry[3] memory regs = [r.identity, r.reputation, r.validation];
        for (uint256 i = existing ? 1 : 0; i < 3; ++i) {
            require(IBootstrap(regs[i].proxy).owner() == deployer, "DeployErc8004: proxy owner is not the deployer");
            _requireVersion(regs[i].proxy);
            require(_implementationOf(regs[i].proxy) == regs[i].implementation, "DeployErc8004: ERC-1967 slot mismatch");
        }
        require(IBootstrap(r.reputation.proxy).getIdentityRegistry() == r.identity.proxy, "DeployErc8004: reputation wiring");
        require(IBootstrap(r.validation.proxy).getIdentityRegistry() == r.identity.proxy, "DeployErc8004: validation wiring");
        if (!existing) {
            require(IIdentity(r.identity.proxy).ownerOf(0) == RESERVED_AGENT_OWNER, "DeployErc8004: agent 0 not parked");
        }
    }
}

interface IBootstrap {
    function initialize(address identityRegistry) external;
    function upgradeToAndCall(address impl, bytes calldata data) external payable;
    function owner() external view returns (address);
    function getVersion() external view returns (string memory);
    function getIdentityRegistry() external view returns (address);
}

interface IIdentity {
    function register(string calldata agentURI) external returns (uint256);
    function transferFrom(address from, address to, uint256 agentId) external;
    function ownerOf(uint256 agentId) external view returns (address);
}
