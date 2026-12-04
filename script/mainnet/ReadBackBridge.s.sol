// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {DeployBridge} from "../hardened/DeployBridge.s.sol";

/// @title ReadBackBridge
/// @notice Runs every read-back of `DeployBridge` against a deployment that is already on chain, after the broadcast.
/// @dev `DeployBridge.run` reads everything back inside its simulation, before the transactions are sent. This script
/// reads the same values from the chains themselves once the transactions are mined: the addresses are the ones the
/// configuration predicts (the deployer and the configured nonces), so run it with the configuration of the
/// deployment, unchanged. It sends nothing.
/// Run: `BRIDGE_CONFIG=<path> forge script script/mainnet/ReadBackBridge.s.sol --tc ReadBackBridge --sig "readBack()"`.
/// It holds only right after deployment: the light-client heads, the open flag and the seal change later.
contract ReadBackBridge is DeployBridge {
    /// @notice Reads every value of both chains back and reverts on the first mismatch.
    function readBack() external {
        BridgeConfig memory config = parseConfig(vm.readFile(vm.envString("BRIDGE_CONFIG")));
        Plan memory plan = predictAddresses(config);
        (ChainDeployment memory deploymentA, ChainDeployment memory deploymentB) = buildDeployments(config, plan);
        _readBackChain(deploymentA);
        _readBackChain(deploymentB);
    }

    function _readBackChain(ChainDeployment memory deployment) private {
        vm.createSelectFork(deployment.chain.rpcAlias);
        if (block.chainid != deployment.chain.chainId) {
            revert ChainIdMismatch(deployment.chain.chainId, block.chainid);
        }
        verifyDeployment(deployment, deployment.plan);
        verifyRegistry(deployment, deployment.plan.gate);
        console2.log("read-back passed on chain", deployment.chain.chainId);
    }
}
