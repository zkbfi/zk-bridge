// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {DeliveryRouter} from "../../../src/hardened/mediator/DeliveryRouter.sol";
import {TokenMediator} from "../../../src/hardened/mediator/TokenMediator.sol";
import {TokenFactory} from "../../../src/hardened/mediator/TokenFactory.sol";
import {IWETH} from "../../../src/hardened/mediator/IWETH.sol";
import {ITokenMediator} from "../../../src/hardened/mediator/ITokenMediator.sol";
import {FeeOnTransferToken} from "../../mocks/FeeOnTransferToken.sol";
import {MediatorBuild} from "../utils/MediatorBuild.sol";
import {MediatorFixture, MockAMB, MockWrappedNative, TEST_CALLBACK_GAS} from "./utils/MediatorSupport.sol";
import {MutantDeliveryRouter} from "./utils/MutantDeliveryRouter.sol";
import {MutantTokenMediator} from "./utils/MutantTokenMediator.sol";
import {MedCutToken} from "./utils/MedMocks.sol";

/// @notice Part B of the router and deposit attack review: which single check stops an attack, shown by removing it.
///
/// Each test takes one protective check of the router or the mediator and one concrete attack that only that check
/// stands against. It shows two things:
///   1. the real contract refuses the attack (exact error) or ends with no loss (exact balances);
///   2. a TEST-ONLY copy with that one check removed (`MutantDeliveryRouter`, `MutantTokenMediator`, in
///      `test/hardened/mediator/utils/`) lets the same attack through, and a named user loses funds.
///
/// The mutants exist only in this test folder. `src/` is not changed.
contract RouterDepositMutantsTest is MediatorFixture {
    event CallFailed(address indexed target, address indexed recipient, uint256 gasGiven);

    uint256 internal constant CALL_GAS = 200_000;
    uint256 internal constant TOO_LITTLE_CALLBACK_GAS = 20_000;
    uint256 internal constant STRANDED = 40 ether;

    MockWrappedNative internal weth;
    DeliveryRouter internal router;
    address internal copyA;
    address internal reward = makeAddr("reward address");
    address internal failedDelivery = makeAddr("failed delivery address");
    address internal attacker = makeAddr("attacker");
    address internal executor = makeAddr("executor");

    function setUp() public override {
        super.setUp();
        weth = new MockWrappedNative();
        router = new DeliveryRouter(ITokenMediator(address(mediatorA)), IWETH(address(weth)), reward, failedDelivery);
        vm.prank(alice);
        mediatorA.relayTokens(address(tokenA), alice, 500_000 ether);
        _deliverAtoB(_lastIndexA());
        copyA = _copyOf(address(tokenA));
        vm.prank(alice);
        IERC20(copyA).approve(address(mediatorB), type(uint256).max);
        vm.prank(alice);
        IERC20(copyA).transfer(attacker, 100 ether);
        vm.prank(attacker);
        IERC20(copyA).approve(address(mediatorB), type(uint256).max);
    }

    // ------------------------------------------------------------------------------------------------ helpers

    function _mutantRouter(MutantDeliveryRouter.Mutation mutation) internal returns (MutantDeliveryRouter) {
        return new MutantDeliveryRouter(ITokenMediator(address(mediatorA)), IWETH(address(weth)), reward, failedDelivery, mutation);
    }

    function _director(address to, uint256 callGas) internal pure returns (DeliveryRouter.FeeDirector memory) {
        return DeliveryRouter.FeeDirector(to, 0, 0, 0, callGas);
    }

    function _send(address from, address to, bytes memory data, uint256 value, uint256 callbackGas)
        internal
        returns (uint256)
    {
        vm.prank(from);
        mediatorB.relayTokensAndCall(copyA, to, value, data, callbackGas);
        return _lastIndexB();
    }

    /// @dev Runs message `index` of chain B through `entry` (a router, real or mutant).
    function _execute(address entry, uint256 index) internal {
        vm.prank(executor, executor);
        DeliveryRouter(payable(entry)).executeMessage(ambA.proofOf(ambB, index));
    }

    /// @dev Alice relays `STRANDED` to `entry` with too little callback gas: the callback fails and her tokens stay in
    /// the router, in flight, until someone sweeps them to the failed delivery address.
    function _strandAlice(address entry) internal {
        _execute(entry, _send(alice, entry, abi.encode(_director(alice, 0)), STRANDED, TOO_LITTLE_CALLBACK_GAS));
        assertEq(tokenA.balanceOf(entry), STRANDED, "alice's tokens wait in the router");
    }

    /// @dev The attack of M2: a delivery of 1 to the attacker with a follow-up call `tokenA.transfer(attacker, 40)`.
    function _transferCallData() internal view returns (bytes memory) {
        return bytes.concat(
            abi.encode(_director(attacker, CALL_GAS)),
            abi.encodePacked(address(tokenA)),
            abi.encodeCall(IERC20.transfer, (attacker, STRANDED))
        );
    }

    // ------------------------------------------------------------------------------------------------ harness check

    /// Claim: the mutant router with no mutation behaves like the real router on everything below. It pays an honest
    /// delivery in full, refuses a stranger's callback with `NotMediator`, and its follow-up call cannot move a stranded
    /// balance (`CallFailed`). Matters: the losses below come from the one removed check, not from the copy.
    function test_M0_harness_unmutatedRouterCopyBehavesLikeTheRealRouter() public {
        MutantDeliveryRouter copy = _mutantRouter(MutantDeliveryRouter.Mutation.None);
        address honest = makeAddr("honest recipient");
        _execute(address(copy), _send(alice, address(copy), abi.encode(_director(honest, 0)), 10 ether, TEST_CALLBACK_GAS));
        assertEq(tokenA.balanceOf(honest), 10 ether, "the honest delivery is paid");

        _strandAlice(address(copy));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(MutantDeliveryRouter.NotMediator.selector, attacker));
        copy.onTokenBridged(address(tokenA), STRANDED, abi.encode(_director(attacker, 0)));

        uint256 index = _send(attacker, address(copy), _transferCallData(), 1 ether, TEST_CALLBACK_GAS);
        vm.expectEmit(true, true, false, true, address(copy));
        emit CallFailed(address(tokenA), attacker, CALL_GAS);
        _execute(address(copy), index);
        assertEq(tokenA.balanceOf(address(copy)), STRANDED, "the stranded tokens stay");
        assertEq(tokenA.balanceOf(attacker), 1 ether);
    }

    /// Claim: the mutant mediator with no mutation records what arrived, as the real mediator does: 99 of a 100 relay of
    /// a token with a 1% fee.
    function test_M0_harness_unmutatedMediatorCopyRecordsWhatArrived() public {
        (MutantTokenMediator copy,,,) = _mutantPair(MutantTokenMediator.Mutation.None);
        FeeOnTransferToken fot = new FeeOnTransferToken("Fee", "FEE");
        fot.mint(alice, 100 ether);
        vm.startPrank(alice);
        fot.approve(address(copy), type(uint256).max);
        copy.relayTokens(address(fot), alice, 100 ether);
        vm.stopPrank();
        assertEq(copy.mediatorBalance(address(fot)), 99 ether);
    }

    // ------------------------------------------------------------------------------------------------ M1: the caller check

    /// Removed check: `onTokenBridged` must be called by the mediator (`NotMediator`).
    ///
    /// Attack: alice's 40 `tokenA` wait in the router after her callback failed. The attacker calls
    /// `onTokenBridged(tokenA, 40, director(attacker))` itself.
    ///
    /// Real router: `NotMediator(attacker)`; the 40 stay and a sweep sends them to the failed delivery address. Mutant:
    /// the router "delivers" the 40 to the attacker, and alice's tokens are gone.
    function test_M1_withoutTheMediatorCheck_aStrangerTakesAnotherUsersStrandedTokens() public {
        _strandAlice(address(router));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(DeliveryRouter.NotMediator.selector, attacker));
        router.onTokenBridged(address(tokenA), STRANDED, abi.encode(_director(attacker, 0)));
        router.sweep(address(tokenA));
        assertEq(tokenA.balanceOf(failedDelivery), STRANDED, "real: the stranded tokens reach the failed delivery address");
        assertEq(tokenA.balanceOf(attacker), 0);

        MutantDeliveryRouter mutant = _mutantRouter(MutantDeliveryRouter.Mutation.NoMediatorCheck);
        _strandAlice(address(mutant));
        vm.prank(attacker);
        mutant.onTokenBridged(address(tokenA), STRANDED, abi.encode(_director(attacker, 0)));
        assertEq(tokenA.balanceOf(attacker), STRANDED, "mutant: the attacker takes alice's 40");
        assertEq(tokenA.balanceOf(address(mutant)), 0);
        vm.expectRevert(abi.encodeWithSelector(MutantDeliveryRouter.NothingToSweep.selector, address(tokenA)));
        mutant.sweep(address(tokenA));
    }

    // ------------------------------------------------------------------------------------------------ M2: routerCaller

    /// Removed check: the follow-up call goes out from `routerCaller`, an account that holds nothing (the fix of the
    /// 2026-11-18 code review, third round).
    ///
    /// Attack: with alice's 40 stranded in the router, the attacker relays 1 copy to the router, naming itself as the
    /// recipient, with the follow-up call `tokenA.transfer(attacker, 40)`.
    ///
    /// Real router: the call fails (`routerCaller` holds 0) and emits `CallFailed`; the attacker has its own 1, the 40
    /// stay. Mutant (call from the router): the call moves alice's 40 to the attacker.
    function test_M2_withoutRouterCaller_aFollowUpCallTakesAnotherUsersStrandedTokens() public {
        _strandAlice(address(router));
        uint256 index = _send(attacker, address(router), _transferCallData(), 1 ether, TEST_CALLBACK_GAS);
        vm.expectEmit(true, true, false, true, address(router));
        emit CallFailed(address(tokenA), attacker, CALL_GAS);
        _execute(address(router), index);
        assertEq(tokenA.balanceOf(attacker), 1 ether, "real: the attacker has its own delivery only");
        assertEq(tokenA.balanceOf(address(router)), STRANDED, "real: alice's 40 stay");

        MutantDeliveryRouter mutant = _mutantRouter(MutantDeliveryRouter.Mutation.CallFromRouter);
        _strandAlice(address(mutant));
        _execute(address(mutant), _send(attacker, address(mutant), _transferCallData(), 1 ether, TEST_CALLBACK_GAS));
        assertEq(tokenA.balanceOf(attacker), 1 ether + 1 ether + STRANDED, "mutant: the attacker takes alice's 40 too");
        assertEq(tokenA.balanceOf(address(mutant)), 0, "mutant: alice's 40 are gone");
    }

    // ------------------------------------------------------------------------------------------------ M3: balance difference

    /// @dev A fresh pair of chains: the mutant mediator on chain A, a real mediator on chain B, each with its own mock
    /// bridge. Four creations from this contract: factory A, mutant A, factory B, mediator B.
    function _mutantPair(MutantTokenMediator.Mutation mutation)
        internal
        returns (MutantTokenMediator onA, TokenMediator onB, MockAMB bridgeA, MockAMB bridgeB)
    {
        bridgeA = new MockAMB(CHAIN_A, CHAIN_B);
        bridgeB = new MockAMB(CHAIN_B, CHAIN_A);
        uint256 nonce = vm.getNonce(address(this));
        address predictedA = vm.computeCreateAddress(address(this), nonce + 1);
        address predictedB = vm.computeCreateAddress(address(this), nonce + 3);
        TokenFactory factoryA = new TokenFactory(predictedA, "Chain B");
        onA = new MutantTokenMediator(
            MutantTokenMediator.MediatorTerms({
                bridge: address(bridgeA),
                remoteMediator: predictedB,
                tokenFactory: address(factoryA)
            }),
            mutation
        );
        onB = MediatorBuild.deploy(
            TokenMediator.MediatorTerms({
                bridge: address(bridgeB),
                remoteMediator: predictedA,
                tokenFactory: address(0),
                boundShareBps: 0,
                boundWindowSeconds: 0
            }),
            "Chain A"
        );
        assertEq(address(onA), predictedA);
        assertEq(address(onB), predictedB);
    }

    /// @dev Alice and bob each relay 100 of a token with a 1% fee from chain A to themselves on chain B, then each relays
    /// every copy they received back to chain A. Returns what each holds at the end, and what the mediator on chain A
    /// holds and records.
    function _feeRoundTrip(address onA, TokenMediator onB, MockAMB bridgeA, MockAMB bridgeB)
        internal
        returns (FeeOnTransferToken fot, uint256 aliceEnd, uint256 bobEnd, uint256 held, uint256 recorded)
    {
        fot = new FeeOnTransferToken("Fee", "FEE");
        address[2] memory users = [alice, bob];
        for (uint256 i = 0; i < 2; i++) {
            fot.mint(users[i], 100 ether);
            vm.startPrank(users[i]);
            fot.approve(onA, type(uint256).max);
            TokenMediator(onA).relayTokens(address(fot), users[i], 100 ether);
            vm.stopPrank();
            (bool delivered,) = bridgeB.deliver(bridgeA, bridgeA.sentCount() - 1);
            assertTrue(delivered);
        }
        address copy = onB.bridgedTokenAddress(address(fot));
        for (uint256 i = 0; i < 2; i++) {
            uint256 copies = IERC20(copy).balanceOf(users[i]);
            vm.startPrank(users[i]);
            IERC20(copy).approve(address(onB), type(uint256).max);
            onB.relayTokens(copy, users[i], copies);
            vm.stopPrank();
            (bool delivered,) = bridgeA.deliver(bridgeB, bridgeB.sentCount() - 1);
            assertTrue(delivered, "the delivery completes (a refused release is final, not a revert)");
        }
        aliceEnd = fot.balanceOf(alice);
        bobEnd = fot.balanceOf(bob);
        held = fot.balanceOf(onA);
        recorded = TokenMediator(onA).mediatorBalance(address(fot));
    }

    /// Removed check: a relay bridges the amount that ARRIVED, measured as the balance of the mediator after the pull
    /// less the balance before (`_pullAndBridge`, around `TokenMediator.sol:428`).
    ///
    /// Attack (Qubit / Meter class: a mint on the other side with no deposit behind it): a token that burns 1% of every
    /// transfer. Alice and bob each relay 100; 99 arrive each time. Each then relays every copy back.
    ///
    /// Real mediator: each deposit records and mints 99; both return trips are paid (98.01 each after the token's own
    /// fee), and the mediator ends with 0 held and 0 recorded. Mutant: each deposit records and mints 100 while 99
    /// arrived, so 200 copies stand on 198 locked. Alice goes first and is paid 99 for her 100 copies; bob's release of
    /// 100 then finds 98, the token refuses the transfer, and the release fails for good (`ReleaseFailed`): bob loses
    /// everything, and 98 stay in the mediator owed to nobody.
    function test_M3_withoutTheBalanceDifference_aFeeTokenDepositLeavesTheLastUserUnpaid() public {
        (, uint256 aliceEnd, uint256 bobEnd, uint256 held, uint256 recorded) =
            _feeRoundTrip(address(mediatorA), mediatorB, ambA, ambB);
        assertEq(aliceEnd, 98.01 ether, "real: alice is paid");
        assertEq(bobEnd, 98.01 ether, "real: bob is paid");
        assertEq(held, 0, "real: nothing left over");
        assertEq(recorded, 0);

        (MutantTokenMediator mutant, TokenMediator onB, MockAMB bridgeA, MockAMB bridgeB) =
            _mutantPair(MutantTokenMediator.Mutation.BridgeNamedValue);
        (, aliceEnd, bobEnd, held, recorded) = _feeRoundTrip(address(mutant), onB, bridgeA, bridgeB);
        assertEq(aliceEnd, 99 ether, "mutant: alice is paid out of bob's deposit");
        assertEq(bobEnd, 0, "mutant: bob loses his whole deposit");
        assertEq(held, 98 ether, "mutant: 98 stuck in the mediator");
        assertEq(recorded, 0, "mutant: owed to nobody");
    }

    // ------------------------------------------------------------------------------------------------ M4: arrived amount

    /// @dev Carol, then the attacker nine times, relay 100 copies of a token native on chain A to a router on chain A
    /// bound to `onA`. The token takes 10% of every transfer out of `onA`. Carol's callback gas is too small, so the 90
    /// that arrive for her stay in the router. Returns what the attacker received and what the router holds at the end.
    function _cutDrain(address onA, TokenMediator onB, MockAMB bridgeA, MockAMB bridgeB)
        internal
        returns (MedCutToken cut, DeliveryRouter cutRouter, uint256 attackerEnd, uint256 routerEnd)
    {
        cut = new MedCutToken();
        cut.mint(alice, 1_100 ether);
        vm.startPrank(alice);
        cut.approve(onA, type(uint256).max);
        TokenMediator(onA).relayTokens(address(cut), carol, 100 ether);
        TokenMediator(onA).relayTokens(address(cut), attacker, 1_000 ether);
        vm.stopPrank();
        // The larger relay first: the copy has no supply until then, and the forgery bound of the test mediators lets a
        // copy with no supply mint only the release that opens the window (`MediatorBuild`).
        bridgeB.deliver(bridgeA, bridgeA.sentCount() - 1);
        bridgeB.deliver(bridgeA, bridgeA.sentCount() - 2);
        address cutCopy = onB.bridgedTokenAddress(address(cut));
        cut.setCut(onA, 1_000);
        cutRouter = new DeliveryRouter(ITokenMediator(onA), IWETH(address(weth)), reward, failedDelivery);

        address[2] memory senders = [carol, attacker];
        for (uint256 s = 0; s < 2; s++) {
            vm.prank(senders[s]);
            IERC20(cutCopy).approve(address(onB), type(uint256).max);
        }
        uint256 runs = 10; // carol once, then the attacker nine times
        for (uint256 i = 0; i < runs; i++) {
            address from = i == 0 ? carol : attacker;
            vm.prank(from);
            onB.relayTokensAndCall(
                cutCopy,
                address(cutRouter),
                100 ether,
                abi.encode(_director(from, 0)),
                i == 0 ? TOO_LITTLE_CALLBACK_GAS : TEST_CALLBACK_GAS
            );
            vm.prank(executor, executor);
            cutRouter.executeMessage(bridgeA.proofOf(bridgeB, bridgeB.sentCount() - 1));
            if (i == 0) assertEq(cut.balanceOf(address(cutRouter)), 90 ether, "carol's 90 wait in the router");
        }
        attackerEnd = cut.balanceOf(attacker);
        routerEnd = cut.balanceOf(address(cutRouter));
    }

    /// Removed check: a native release with a call reports to `onTokenBridged` the amount that ARRIVED at the recipient,
    /// measured as its balance after the transfer less its balance before (`TokenMediator._arrived`, HB-07).
    ///
    /// Attack (draining another user's in-flight funds): a token that takes 10% of every transfer out of the mediator.
    /// Carol's 90 wait in the router after her callback failed. The attacker relays 100 to the router nine times.
    ///
    /// Real mediator: each callback reports 90, the attacker gets the 810 that arrived for it, and a sweep sends carol's
    /// 90 to the failed delivery address. Mutant: each callback reports 100, the router pays 100 from a balance of 90 plus
    /// carol's tokens, the attacker gets 900, and a sweep finds nothing.
    function test_M4_withoutTheArrivedAmount_aCutTokenDeliveryTakesAnotherUsersStrandedTokens() public {
        (MutantTokenMediator real, TokenMediator realB, MockAMB realBridgeA, MockAMB realBridgeB) =
            _mutantPair(MutantTokenMediator.Mutation.None);
        (MedCutToken cut, DeliveryRouter cutRouter, uint256 attackerEnd, uint256 routerEnd) =
            _cutDrain(address(real), realB, realBridgeA, realBridgeB);
        assertEq(attackerEnd, 810 ether, "unmutated copy: the attacker gets what arrived for it");
        assertEq(routerEnd, 90 ether, "unmutated copy: carol's 90 stay");
        cutRouter.sweep(address(cut));
        assertEq(cut.balanceOf(failedDelivery), 90 ether, "unmutated copy: sweep sends carol's 90 on");

        (cut, cutRouter, attackerEnd, routerEnd) =
            _cutDrain(address(mediatorA), mediatorB, ambA, ambB);
        assertEq(attackerEnd, 810 ether, "real: the attacker gets what arrived for it");
        assertEq(routerEnd, 90 ether, "real: carol's 90 stay");

        (MutantTokenMediator mutant, TokenMediator onB, MockAMB bridgeA, MockAMB bridgeB) =
            _mutantPair(MutantTokenMediator.Mutation.CallbackNamedValue);
        (cut, cutRouter, attackerEnd, routerEnd) = _cutDrain(address(mutant), onB, bridgeA, bridgeB);
        assertEq(attackerEnd, 900 ether, "mutant: nine deliveries pay 900 while 810 arrived");
        assertEq(routerEnd, 0, "mutant: carol's 90 are gone");
        vm.expectRevert(abi.encodeWithSelector(DeliveryRouter.NothingToSweep.selector, address(cut)));
        cutRouter.sweep(address(cut));
    }
}
