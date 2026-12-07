// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ChainPePayment} from "../src/ChainPePayment.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {M1TestIdentityRegistry} from "../src/temporary/M1TestIdentityRegistry.sol";

/// M1 deployment: TEMPORARY identity (M1TestIdentityRegistry, non-ERC-8004) + ServiceRegistry + ChainPePayment
/// against the real payment token. The M2 deployment replaces all three addresses.
///
/// The token address is passed in by the caller from packages/shared (never typed here):
///   CHAINPE_TOKEN_ADDRESS=<from getNetwork()> forge script script/DeployM1.s.sol \
///     --rpc-url $AEVUM_RPC_URL --account <keystore name> --broadcast --slow
/// Then: node script/write-deployment.mjs --network aevum-testnet --script DeployM1.s.sol
contract DeployM1 is Script {
    function run() external returns (M1TestIdentityRegistry identity, ServiceRegistry registry, ChainPePayment payment) {
        address token = vm.envAddress("CHAINPE_TOKEN_ADDRESS");
        require(token.code.length > 0, "DeployM1: no code at the token address");
        require(IERC20Metadata(token).decimals() == 6, "DeployM1: token decimals != 6");

        vm.startBroadcast();
        identity = new M1TestIdentityRegistry();
        registry = new ServiceRegistry(IIdentityRegistry(address(identity)), token);
        payment = new ChainPePayment(IERC20(token), registry, IIdentityRegistry(address(identity)));
        vm.stopBroadcast();

        console2.log("M1TestIdentityRegistry (TEMPORARY, non-ERC-8004):", address(identity));
        console2.log("ServiceRegistry:", address(registry));
        console2.log("ChainPePayment:", address(payment));
    }
}
