// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {DeliveryRouter} from "../../../src/hardened/mediator/DeliveryRouter.sol";
import {ExactGasCall} from "../../../src/hardened/mediator/ExactGasCall.sol";
import {TokenMediator} from "../../../src/hardened/mediator/TokenMediator.sol";
import {IWETH} from "../../../src/hardened/mediator/IWETH.sol";
import {ITokenMediator} from "../../../src/hardened/mediator/ITokenMediator.sol";
import {MediatorFixture, MockAMB, MockWrappedNative, TEST_CALLBACK_GAS} from "./utils/MediatorSupport.sol";
import {MedCutToken} from "./utils/MedMocks.sol";
import {NoReturnToken} from "../../mocks/NoReturnToken.sol";
import {CoinRelayer, SweepHookToken} from "./utils/AttackMocks.sol";

/// @notice Attacks on the delivery router of the classes that hit Socket (2024) and LI.FI (2024): a router that makes
/// arbitrary calls for its users, and so can spend their standing approvals or its own balance. Each test is one
/// concrete attempt by an attacker against the real router, mediator and (mock) message bridge, and asserts the exact
/// error or the exact balances afterwards.
///
/// The world: `tokenA` lives on chain A. Alice moved half of hers to chain B, where she holds its copy. The router
/// under attack is the router on chain A, so a sender on chain B relays the copy back to it with a director, and the
/// mediator on chain A releases `tokenA` to the router. Alice keeps a standing approval of `type(uint256).max` to the
/// mediator on chain A (from the fixture).
///
/// The first test is a regression test (`test_regression_...`) for an attack that succeeded against the code before
/// HB-07. Every test is refused or ends with no loss.
contract RouterAttacksTest is MediatorFixture {
    event CallFailed(address indexed target, address indexed recipient, uint256 gasGiven);

    uint256 internal constant CALL_GAS = 200_000;
    /// @dev A callback gas that the router cannot finish with: the mediator records `CallbackFailed` and the tokens stay
    /// in the router, waiting for `sweep`.
    uint256 internal constant TOO_LITTLE_CALLBACK_GAS = 20_000;

    MockWrappedNative internal weth;
    DeliveryRouter internal router;
    address internal routerCaller;
    address internal copyA;
    address internal reward = makeAddr("reward address");
    address internal failedDelivery = makeAddr("failed delivery address");
    address internal recipient = makeAddr("recipient");
    address internal attacker = makeAddr("attacker");
    address internal executor = makeAddr("executor");

    function setUp() public override {
        super.setUp();
        weth = new MockWrappedNative();
        router = new DeliveryRouter(ITokenMediator(address(mediatorA)), IWETH(address(weth)), reward, failedDelivery);
        routerCaller = address(router.routerCaller());
        vm.prank(alice);
        mediatorA.relayTokens(address(tokenA), alice, 500_000 ether);
        _deliverAtoB(_lastIndexA());
        copyA = _copyOf(address(tokenA));
        vm.prank(alice);
        IERC20(copyA).approve(address(mediatorB), type(uint256).max);
        // The attacker holds 100 copies on chain B.
        vm.prank(alice);
        IERC20(copyA).transfer(attacker, 100 ether);
        vm.prank(attacker);
        IERC20(copyA).approve(address(mediatorB), type(uint256).max);
    }

    // ------------------------------------------------------------------------------------------------ helpers

    function _director(address to, uint256 callGas) internal pure returns (DeliveryRouter.FeeDirector memory) {
        return DeliveryRouter.FeeDirector(to, 0, 0, 0, callGas);
    }

    function _withCall(DeliveryRouter.FeeDirector memory director, address target, bytes memory callData)
        internal
        pure
        returns (bytes memory)
    {
        return bytes.concat(abi.encode(director), abi.encodePacked(target), callData);
    }

    /// @dev `from` relays `value` of the copy `copy` on chain B to the router on chain A, with `data`.
    function _send(address from, address copy, bytes memory data, uint256 value, uint256 callbackGas)
        internal
        returns (uint256)
    {
        vm.prank(from);
        mediatorB.relayTokensAndCall(copy, address(router), value, data, callbackGas);
        return _lastIndexB();
    }

    function _execute(uint256 index) internal {
        vm.prank(executor, executor);
        router.executeMessage(ambA.proofOf(ambB, index));
    }

    /// @dev Alice relays 40 copies to the router with a callback gas that is too small: the callback fails, and the 40
    /// `tokenA` she sent stay in the router, in flight, until someone calls `sweep`.
    function _strandFortyOfAlice() internal {
        _execute(_send(alice, copyA, abi.encode(_director(alice, 0)), 40 ether, TOO_LITTLE_CALLBACK_GAS));
        assertEq(tokenA.balanceOf(address(router)), 40 ether, "alice's 40 wait in the router");
    }

    // ------------------------------------------------------------------------------------------------ the exploit

    /// REGRESSION (HB-07; an exploit against the code before the fix). Class: draining another user's in-flight funds.
    ///
    /// `onTokenBridged` pays `min(balance of the router, value reported by the mediator)` (`_deliverableAmount`). Before
    /// the fix, for a token that takes a cut on transfer, the mediator reported the value it sent, the router received
    /// less, and the difference was made up from whatever else of that token sat in the router. Tokens sit there when
    /// another sender's callback failed (callback gas too small), after a plain relay that named the router, or after a
    /// refused hand-off. They are meant to go to `failedDeliveryAddress` by `sweep`.
    ///
    /// Sequence: a token native on chain A takes 10% of every transfer out of the mediator on chain A. Carol relays 100
    /// copies to the router with too little callback gas: 90 arrive and stay in the router. The attacker relays 100
    /// copies to the router naming itself as the recipient, nine times. Before the fix each delivery paid 100 while 90
    /// arrived, so 10 came out of Carol's 90 each time, and `sweep` found nothing after nine.
    ///
    /// Now the mediator measures what arrived at the router and reports that (90) to `onTokenBridged`, so the router pays
    /// the attacker exactly what arrived for it, `TokensBridged` still shows the released 100, and Carol's 90 stay in the
    /// router until `sweep` sends them to the failed delivery address. The mutant mediator that reports the named value
    /// (`RouterDepositMutants.t.sol` M4) shows the drain again.

    /// @notice Regression for HB-07's balance read: a token whose `transfer` returns nothing (USDT-shaped) must report
    /// the whole amount that arrived. Yul evaluates arguments right to left, so a `returndatasize()` written beside its
    /// `staticcall` reads the return data of the call before it (the transfer, which returns none), and the router was
    /// told that 0 arrived; it then paid the recipient nothing and kept the tokens for `sweep`.
    function test_regression_aNoReturnTokenDeliveryReportsWhatArrived() public {
        NoReturnToken plain = new NoReturnToken();
        plain.mint(alice, 1_000e6);
        vm.startPrank(alice);
        plain.approve(address(mediatorA), type(uint256).max);
        mediatorA.relayTokens(address(plain), alice, 1_000e6);
        vm.stopPrank();
        _deliverAtoB(_lastIndexA());
        address plainCopy = _copyOf(address(plain));
        vm.prank(alice);
        IERC20(plainCopy).approve(address(mediatorB), type(uint256).max);

        uint256 index = _send(alice, plainCopy, abi.encode(_director(recipient, 0)), 100e6, TEST_CALLBACK_GAS);
        vm.expectCall(
            address(router),
            abi.encodeCall(DeliveryRouter.onTokenBridged, (address(plain), 100e6, abi.encode(_director(recipient, 0))))
        );
        _execute(index);
        assertEq(plain.balanceOf(recipient), 100e6, "the recipient is paid the 100 that arrived");
        assertEq(plain.balanceOf(address(router)), 0, "nothing is left in the router for sweep");
    }

    function test_regression_aCutTokenDeliveryIsNotToppedUpFromTokensAnotherSenderLeftInTheRouter() public {
        MedCutToken cut = new MedCutToken();
        cut.mint(alice, 1_100 ether);
        vm.startPrank(alice);
        cut.approve(address(mediatorA), type(uint256).max);
        mediatorA.relayTokens(address(cut), carol, 100 ether);
        mediatorA.relayTokens(address(cut), attacker, 1_000 ether);
        vm.stopPrank();
        // The larger relay first: the copy has no supply until then, and the forgery bound of the test mediators lets a
        // copy with no supply mint only the release that opens the window (`MediatorBuild`).
        _deliverAtoB(_lastIndexA());
        _deliverAtoB(_lastIndexA() - 1);
        address cutCopy = _copyOf(address(cut));
        assertEq(cut.balanceOf(address(mediatorA)), 1_100 ether);
        cut.setCut(address(mediatorA), 1_000); // 10% of every transfer out of the mediator on chain A

        // Carol's in-flight funds: her callback fails and 90 stay in the router.
        vm.prank(carol);
        IERC20(cutCopy).approve(address(mediatorB), type(uint256).max);
        _execute(_send(carol, cutCopy, abi.encode(_director(carol, 0)), 100 ether, TOO_LITTLE_CALLBACK_GAS));
        assertEq(cut.balanceOf(address(router)), 90 ether, "carol's 90 wait in the router for sweep");
        assertEq(cut.balanceOf(carol), 0, "carol was not paid");

        // The attacker: one delivery of 100. The mediator releases 100 and reports the 90 that arrived.
        vm.prank(attacker);
        IERC20(cutCopy).approve(address(mediatorB), type(uint256).max);
        uint256 index = _send(attacker, cutCopy, abi.encode(_director(attacker, 0)), 100 ether, TEST_CALLBACK_GAS);
        vm.expectEmit(true, true, false, true, address(mediatorA));
        emit TokenMediator.TokensBridged(address(cut), address(router), 100 ether, bytes32(0));
        vm.expectCall(
            address(router),
            abi.encodeCall(DeliveryRouter.onTokenBridged, (address(cut), 90 ether, abi.encode(_director(attacker, 0))))
        );
        _execute(index);
        assertEq(cut.balanceOf(attacker), 90 ether, "paid the 90 that arrived for it");
        assertEq(cut.balanceOf(address(router)), 90 ether, "carol's 90 are untouched");

        // Eight more deliveries change nothing for carol.
        for (uint256 i = 0; i < 8; i++) {
            _execute(_send(attacker, cutCopy, abi.encode(_director(attacker, 0)), 100 ether, TEST_CALLBACK_GAS));
        }
        assertEq(cut.balanceOf(attacker), 810 ether, "nine deliveries paid the 810 that arrived for them");
        assertEq(cut.balanceOf(address(router)), 90 ether, "carol's 90 are still in the router");

        router.sweep(address(cut));
        assertEq(cut.balanceOf(failedDelivery), 90 ether, "sweep sends carol's 90 to the failed delivery address");
        assertEq(cut.balanceOf(address(router)), 0);
    }

    // ------------------------------------------------------------------------------------------------ approvals

    /// Attack: Socket-style approval drain. The follow-up call targets `tokenA` with
    /// `transferFrom(alice, attacker, 500,000)`; alice has a standing max approval to the mediator on chain A.
    /// Rejected: the call comes from `routerCaller`, which no one approved. `ERC20InsufficientAllowance(routerCaller, 0,
    /// 500,000)`, the router emits `CallFailed`, alice keeps every token and the attacker gets only its own delivery.
    function test_R1_aCallCannotSpendAStandingApprovalToTheMediator() public {
        uint256 aliceBefore = tokenA.balanceOf(alice);
        assertEq(tokenA.allowance(alice, address(mediatorA)), type(uint256).max, "alice's standing approval");
        bytes memory callData = abi.encodeCall(IERC20.transferFrom, (alice, attacker, aliceBefore));

        vm.prank(routerCaller);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, routerCaller, 0, aliceBefore)
        );
        tokenA.transferFrom(alice, attacker, aliceBefore);

        uint256 index = _send(attacker, copyA, _withCall(_director(attacker, CALL_GAS), address(tokenA), callData), 1 ether, TEST_CALLBACK_GAS);
        vm.expectEmit(true, true, false, true, address(router));
        emit CallFailed(address(tokenA), attacker, CALL_GAS);
        _execute(index);

        assertEq(tokenA.balanceOf(alice), aliceBefore, "alice keeps every token");
        assertEq(tokenA.balanceOf(attacker), 1 ether, "the attacker has its own delivery only");
    }

    /// Attack: a user who approved the ROUTER itself (by mistake, or because another router asked for it). The call
    /// targets `tokenA.transferFrom(dave, attacker, 1,000)`. Rejected: the router never calls `transferFrom` and the
    /// call comes from `routerCaller`, so the approval is unreachable: `ERC20InsufficientAllowance(routerCaller, 0,
    /// 1,000)`, `CallFailed`, dave keeps 1,000.
    function test_R2_aCallCannotSpendAnApprovalToTheRouter() public {
        tokenA.mint(dave, 1_000 ether);
        vm.prank(dave);
        tokenA.approve(address(router), type(uint256).max);
        bytes memory callData = abi.encodeCall(IERC20.transferFrom, (dave, attacker, 1_000 ether));

        vm.prank(routerCaller);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, routerCaller, 0, 1_000 ether)
        );
        tokenA.transferFrom(dave, attacker, 1_000 ether);

        uint256 index = _send(attacker, copyA, _withCall(_director(attacker, CALL_GAS), address(tokenA), callData), 1 ether, TEST_CALLBACK_GAS);
        vm.expectEmit(true, true, false, true, address(router));
        emit CallFailed(address(tokenA), attacker, CALL_GAS);
        _execute(index);

        assertEq(tokenA.balanceOf(dave), 1_000 ether, "dave keeps every token");
        assertEq(tokenA.balanceOf(attacker), 1 ether);
    }

    /// Attack: the follow-up call asks the bridge on chain A to send the mediator on chain B
    /// `handleBridgedTokens(tokenA, attacker, 1,000,000)`, a mint of a million copies. The call itself succeeds (the
    /// bridge is open to anyone), but the message names `routerCaller` as its sender. Rejected on chain B:
    /// `WrongRemoteMediator(mediatorA, routerCaller)`, and no copy is minted.
    function test_R3_aMessageSentFromTheCallIsRefusedByTheOtherMediator() public {
        bytes memory mint = abi.encodeCall(TokenMediator.handleBridgedTokens, (address(tokenA), attacker, 1_000_000 ether));
        bytes memory callData = abi.encodeCall(MockAMB.requireToPassMessage, (address(mediatorB), mint, 0));
        uint256 copiesBefore = IERC20(copyA).totalSupply();

        _execute(_send(attacker, copyA, _withCall(_director(attacker, CALL_GAS), address(ambA), callData), 1 ether, TEST_CALLBACK_GAS));
        uint256 sentFromCall = _lastIndexA();
        assertEq(ambA.messageAt(sentFromCall).sender, routerCaller, "the message names routerCaller as its sender");

        (bool ok, bytes memory returned) = _deliverAtoB(sentFromCall);
        assertFalse(ok, "the mediator on chain B refuses it");
        assertEq(
            returned,
            abi.encodeWithSelector(TokenMediator.WrongRemoteMediator.selector, address(mediatorA), routerCaller)
        );
        assertEq(IERC20(copyA).balanceOf(attacker), 99 ether, "the attacker holds what it held, less the 1 it sent");
        assertEq(IERC20(copyA).totalSupply(), copiesBefore - 1 ether, "no copy minted; only the 1 the attacker sent was burned");
    }

    /// Attack: the follow-up call targets a handler of the mediator: `handleNativeTokens(tokenA, attacker, 500,000)`,
    /// a release of every locked token. Rejected: `NotBridge(routerCaller)`, `CallFailed`, the lock and the record stay.
    function test_R4_aCallToAMediatorHandlerIsRefused() public {
        uint256 locked = tokenA.balanceOf(address(mediatorA));
        bytes memory callData = abi.encodeCall(TokenMediator.handleNativeTokens, (address(tokenA), attacker, locked));

        vm.prank(routerCaller);
        vm.expectRevert(abi.encodeWithSelector(TokenMediator.NotBridge.selector, routerCaller));
        mediatorA.handleNativeTokens(address(tokenA), attacker, locked);

        uint256 index = _send(attacker, copyA, _withCall(_director(attacker, CALL_GAS), address(mediatorA), callData), 1 ether, TEST_CALLBACK_GAS);
        vm.expectEmit(true, true, false, true, address(router));
        emit CallFailed(address(mediatorA), attacker, CALL_GAS);
        _execute(index);

        assertEq(tokenA.balanceOf(address(mediatorA)), locked - 1 ether, "only the attacker's own 1 left the lock");
        assertEq(mediatorA.mediatorBalance(address(tokenA)), locked - 1 ether);
        assertEq(tokenA.balanceOf(attacker), 1 ether);
    }

    // ------------------------------------------------------------------------------------------------ the native coin

    /// Attack: msg.value reuse. The router holds 5 stray wrapped tokens. During a delivery, the follow-up call reaches
    /// a contract that calls `wrapAndRelayTokens{value: 1}(attacker)` on the router, hoping the router relays more than
    /// the 1 it was given, or leaves an allowance. Result: exactly 1 is relayed (one message, the record of the
    /// wrapped token grows by 1), the 5 stray stay in the router, and the router's allowance to the mediator is zero.
    /// A wrap with no coin is refused by the mediator with `ZeroAmount`.
    function test_R5_aReentrantWrapRelaysOnlyItsOwnCoin() public {
        vm.deal(alice, 5 ether);
        vm.startPrank(alice);
        weth.deposit{value: 5 ether}();
        weth.transfer(address(router), 5 ether);
        vm.stopPrank();
        CoinRelayer relayer = new CoinRelayer(address(router), attacker, 1 ether);
        vm.deal(address(relayer), 1 ether);

        uint256 index = _send(
            attacker,
            copyA,
            _withCall(_director(attacker, 600_000), address(relayer), hex"01"),
            1 ether,
            2_000_000
        );
        uint256 sentBefore = ambA.sentCount();
        _execute(index);

        assertEq(relayer.runs(), 1, "the call ran");
        assertTrue(relayer.ok(), "the reentrant wrap went through");
        assertEq(ambA.sentCount(), sentBefore + 1, "one relay message");
        assertEq(mediatorA.mediatorBalance(address(weth)), 1 ether, "exactly the 1 that came with the call");
        assertEq(weth.balanceOf(address(mediatorA)), 1 ether);
        assertEq(weth.balanceOf(address(router)), 5 ether, "the stray 5 stay");
        assertEq(weth.allowance(address(router), address(mediatorA)), 0, "no allowance is left");
        assertEq(address(relayer).balance, 0);

        vm.expectRevert(abi.encodeWithSelector(TokenMediator.ZeroAmount.selector));
        router.wrapAndRelayTokens(attacker);
    }

    /// Attack: coin forced into the router (a self-destruct, or `vm.deal` here; `receive` refuses everyone but the
    /// wrapped token) and then an unwrapping delivery, hoping the coin payout reads the router's coin balance. Result:
    /// the recipient gets exactly the 10 delivered, and the 5 forced in stay. A direct coin transfer is refused with
    /// `NotWrappedTokenSender`.
    function test_R6_forcedCoinInTheRouterIsNeverPaidOut() public {
        vm.deal(alice, 10 ether);
        vm.startPrank(alice);
        weth.deposit{value: 10 ether}();
        weth.approve(address(mediatorA), type(uint256).max);
        vm.stopPrank();
        _bridgeAtoB(alice, address(weth), alice, 10 ether);
        address wethCopy = _copyOf(address(weth));
        vm.prank(alice);
        IERC20(wethCopy).approve(address(mediatorB), type(uint256).max);

        vm.deal(attacker, 1 ether);
        vm.prank(attacker);
        (bool sent, bytes memory refused) = address(router).call{value: 1 ether}("");
        assertFalse(sent);
        assertEq(refused, abi.encodeWithSelector(DeliveryRouter.NotWrappedTokenSender.selector, attacker));

        vm.deal(address(router), 5 ether);
        DeliveryRouter.FeeDirector memory unwrap = DeliveryRouter.FeeDirector(recipient, router.UNWRAP(), 0, 0, 0);
        _execute(_send(alice, wethCopy, abi.encode(unwrap), 10 ether, TEST_CALLBACK_GAS));

        assertEq(recipient.balance, 10 ether, "exactly the delivered 10");
        assertEq(address(router).balance, 5 ether, "the forced 5 stay");
        assertEq(weth.balanceOf(address(router)), 0);
        assertEq(executor.balance, 0, "the deliverer gets no coin");
    }

    // ------------------------------------------------------------------------------------------------ sweep

    /// Attack: sweep abuse. The attacker calls `sweep` with its own fake token, whose `transfer` (the push to the
    /// failed delivery address) tries to sweep alice's 40 stranded `tokenA` from inside the first sweep. Rejected: the
    /// inner sweep reverts with `ReentrancyGuardReentrantCall`; alice's 40 stay, and a later honest sweep sends them to
    /// the failed delivery address, not to the caller.
    function test_R7_aSweepOfAFakeTokenCannotReenterTheSweep() public {
        _strandFortyOfAlice();
        SweepHookToken fake = new SweepHookToken(router, address(tokenA));

        vm.prank(attacker);
        router.sweep(address(fake));

        assertEq(fake.transfers(), 1);
        assertFalse(fake.innerOk(), "the inner sweep failed");
        assertEq(fake.innerReturned(), abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector));
        assertEq(tokenA.balanceOf(address(router)), 40 ether, "alice's 40 stay");

        vm.prank(attacker);
        router.sweep(address(tokenA));
        assertEq(tokenA.balanceOf(failedDelivery), 40 ether, "the honest sweep pays the failed delivery address");
        assertEq(tokenA.balanceOf(attacker), 0, "the caller gets nothing");
    }

    /// Attack: a stranger calls the router's callback directly, naming itself as the recipient, to take alice's 40
    /// stranded tokens. Rejected: `NotMediator(attacker)`, the 40 stay.
    function test_R8_aStrangerCannotCallTheCallbackToTakeStrandedTokens() public {
        _strandFortyOfAlice();
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(DeliveryRouter.NotMediator.selector, attacker));
        router.onTokenBridged(address(tokenA), 40 ether, abi.encode(_director(attacker, 0)));
        assertEq(tokenA.balanceOf(address(router)), 40 ether);
        assertEq(tokenA.balanceOf(attacker), 0);
    }

    /// Attack: a follow-up call that transfers the router's stranded balance to the attacker,
    /// `tokenA.transfer(attacker, 40)` (the 2026-11-18 finding that moved the call to `routerCaller`). Rejected:
    /// `ERC20InsufficientBalance(routerCaller, 0, 40)`, `CallFailed`, alice's 40 stay.
    function test_R9_aCallCannotMoveTheStrandedBalanceOfTheRouter() public {
        _strandFortyOfAlice();
        bytes memory callData = abi.encodeCall(IERC20.transfer, (attacker, 40 ether));

        vm.prank(routerCaller);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, routerCaller, 0, 40 ether));
        tokenA.transfer(attacker, 40 ether);

        uint256 index = _send(attacker, copyA, _withCall(_director(attacker, CALL_GAS), address(tokenA), callData), 1 ether, TEST_CALLBACK_GAS);
        vm.expectEmit(true, true, false, true, address(router));
        emit CallFailed(address(tokenA), attacker, CALL_GAS);
        _execute(index);
        assertEq(tokenA.balanceOf(address(router)), 40 ether, "alice's 40 stay");
        assertEq(tokenA.balanceOf(attacker), 1 ether, "the attacker has its own delivery only");
    }

    // ------------------------------------------------------------------------------------------------ griefing

    /// Attack: griefing an honest delivery that alice paid for. The attacker runs it first through the router with too
    /// little gas, hoping the mediator records `CallbackFailed` and the tokens get stranded. Rejected: the whole
    /// delivery reverts with `ExactGasCall.InsufficientGas`, nothing moves, the delivery slot is back to idle (1), and
    /// the next deliverer with enough gas pays the recipient in full.
    function test_R10_aStarvedDeliveryRevertsWholeAndTheMessageStaysDeliverable() public {
        uint256 index = _send(alice, copyA, abi.encode(_director(recipient, 0)), 50 ether, TEST_CALLBACK_GAS);

        vm.prank(attacker, attacker);
        (bool ok, bytes memory returned) =
            address(router).call{gas: 600_000}(abi.encodeCall(DeliveryRouter.executeMessage, (ambA.proofOf(ambB, index))));
        assertFalse(ok, "the starved delivery reverts");
        assertEq(bytes4(returned), ExactGasCall.InsufficientGas.selector);
        assertEq(tokenA.balanceOf(recipient), 0);
        assertEq(tokenA.balanceOf(address(router)), 0, "nothing stranded");
        assertEq(uint256(vm.load(address(router), router.DELIVERY_SLOT())), 0, "the slot was never written");

        _execute(index);
        assertEq(tokenA.balanceOf(recipient), 50 ether, "the honest deliverer pays in full");
        assertEq(uint256(vm.load(address(router), router.DELIVERY_SLOT())), 1, "idle");
    }
}
