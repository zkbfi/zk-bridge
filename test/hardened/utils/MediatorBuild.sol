// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {TokenMediator} from "../../../src/hardened/mediator/TokenMediator.sol";
import {TokenFactory} from "../../../src/hardened/mediator/TokenFactory.sol";
import {MATURITY_WINDOWS} from "../../../src/hardened/mediator/MediatorPayloads.sol";

/// @notice Deploys a token mediator as the deploy scripts do: first its token factory, which names the mediator at the
/// next nonce of the caller, then the mediator, which takes the factory as a term. Two creations from the caller.
library MediatorBuild {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @notice The creations of one `deploy`: the factory, then the mediator.
    uint256 internal constant CREATIONS = 2;

    /// @notice The bound that `deploy` gives a mediator whose terms name none (both terms zero): the whole of a token
    /// per window of one second. `MockAMB` moves the clock one second before each delivery, so a test that is not
    /// about the bound sees a new window at each delivery. A test of the bound itself names its own terms.
    uint256 internal constant DEFAULT_BOUND_SHARE_BPS = 10_000;
    uint256 internal constant DEFAULT_BOUND_WINDOW_SECONDS = 1;

    /// @notice The seconds that the test bridges move the clock before and after each delivery: one more than the
    /// windows an inflow takes to mature (`TokenMediator.BOUND_MATURITY_WINDOWS`), of the default window, so what was
    /// locked or minted before a delivery counts toward the base of the default bound.
    uint256 internal constant MATURE_SECONDS = (MATURITY_WINDOWS + 1) * DEFAULT_BOUND_WINDOW_SECONDS;

    /// @notice Deploys the factory and the mediator. `terms.tokenFactory` is overwritten with the new factory. Terms
    /// with no bound (both zero) get the default bound above.
    function deploy(TokenMediator.MediatorTerms memory terms, string memory remoteChainName)
        internal
        returns (TokenMediator mediator)
    {
        if (terms.boundShareBps == 0 && terms.boundWindowSeconds == 0) {
            terms.boundShareBps = DEFAULT_BOUND_SHARE_BPS;
            terms.boundWindowSeconds = DEFAULT_BOUND_WINDOW_SECONDS;
        }
        address predicted = VM.computeCreateAddress(address(this), VM.getNonce(address(this)) + 1);
        terms.tokenFactory = address(new TokenFactory(predicted, remoteChainName));
        mediator = new TokenMediator(terms);
    }

    /// @notice The address of the mediator of a `deploy` that starts at `nonce` of `deployer`.
    function predictMediator(address deployer, uint256 nonce) internal pure returns (address) {
        return VM.computeCreateAddress(deployer, nonce + 1);
    }
}
