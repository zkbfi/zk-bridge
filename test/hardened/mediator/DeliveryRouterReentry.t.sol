// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DeliveryRouter} from "../../../src/hardened/mediator/DeliveryRouter.sol";
import {MessageBridge} from "../../../src/hardened/MessageBridge.sol";
import {TokenMediator} from "../../../src/hardened/mediator/TokenMediator.sol";
import {IWETH} from "../../../src/hardened/mediator/IWETH.sol";
import {ITokenMediator} from "../../../src/hardened/mediator/ITokenMediator.sol";
import {MediatorFixture, TEST_CALLBACK_GAS} from "./utils/MediatorSupport.sol";
import {MedReentryToken, MedDenyListWrappedNative} from "./utils/MedMocks.sol";

/// @notice On a message bridge that runs one message inside another, a payout hook of a recipient can try to deliver
/// another message while a delivery runs. The mock bridge of these tests (`MockAMB`) does that; `MessageBridge` refuses
/// with `MessageInProgress`. Since the forgery bound (2026-11-25) the mediator refuses it too: its handlers and
/// `releaseQueued` share one release guard, so the nested handler reverts with `ReleaseInProgress`, the nested message
/// stays undelivered, and it is delivered later like any other. The router's `Reentered` hand-off is still reached
/// through a `sweep` (`BridgeWorld.t.sol`, `test_aMessageExecutedDuringASweepIsHandedOffAsReentered`).
contract DeliveryRouterReentryTest is MediatorFixture {
    MedDenyListWrappedNative internal weth;
    MedReentryToken internal token;
    DeliveryRouter internal router;
    address internal reward = makeAddr("reward address");
    address internal recipient = makeAddr("recipient");
    address internal otherRecipient = makeAddr("other recipient");
    address internal failedDelivery = makeAddr("failed delivery address");
    address internal copy;

    event DeliveryFailed(address indexed token, address indexed recipient, uint256 amount, DeliveryRouter.Reason reason);

    function setUp() public override {
        super.setUp();
        weth = new MedDenyListWrappedNative();
        router = new DeliveryRouter(ITokenMediator(address(mediatorA)), IWETH(address(weth)), reward, failedDelivery);
        token = new MedReentryToken();
        token.mint(alice, 1_000_000 ether);
        vm.startPrank(alice);
        token.approve(address(mediatorA), type(uint256).max);
        mediatorA.relayTokens(address(token), alice, 500_000 ether);
        vm.stopPrank();
        _deliverAtoB(_lastIndexA());
        copy = _copyOf(address(token));
    }

    uint256 private _sent;

    function _terms(address to, uint256 settings, uint256 limit, uint256 multiplier)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(DeliveryRouter.FeeDirector(to, settings, limit, multiplier, 0));
    }

    /// @dev The callback gas of an outer message. A nested message runs inside the callback of the outer one, so it must
    /// fit: its callback gets `NESTED_CALLBACK_GAS`, and the outer callback has room for it and for the outer work.
    uint256 internal constant OUTER_CALLBACK_GAS = 3_000_000;
    uint256 internal constant NESTED_CALLBACK_GAS = 300_000;

    function _send(bytes memory data, uint256 value) internal returns (uint256) {
        // The first message of a test is the outer one, the next is nested.
        uint256 callbackGas = _sent++ == 0 ? OUTER_CALLBACK_GAS : NESTED_CALLBACK_GAS;
        vm.startPrank(alice);
        IERC20(copy).approve(address(mediatorB), type(uint256).max);
        mediatorB.relayTokensAndCall(copy, address(router), value, data, callbackGas);
        vm.stopPrank();
        return _lastIndexB();
    }

    /// @dev Arms the token so that the payment to `recipient` makes the token execute message `nestedIndex` on the
    /// bridge, as a recipient hook would.
    function _armReentry(uint256 nestedIndex) internal {
        token.arm(
            recipient,
            address(ambA),
            abi.encodeCall(MessageBridge.executeMessage, (ambA.proofOf(ambB, nestedIndex)))
        );
    }

    function _run(uint256 index) internal {
        vm.prank(bob, bob);
        router.executeMessage(ambA.proofOf(ambB, index));
    }

    /// Claim: the stranding. Shows: after a delivery whose recipient hook delivers a second message, the router holds
    /// none of the tokens of the second message. Before the fix the callback reverted on the guard, and the tokens stayed
    /// in the router with no record.
    function test_aReentrantCallbackLeavesNoTokensInTheRouter() public {
        uint256 outer = _send(_terms(recipient, 1, 1 ether, 0), 100 ether);
        uint256 nested = _send(_terms(otherRecipient, 1, 2 ether, 0), 50 ether);
        _armReentry(nested);

        _run(outer);

        assertEq(token.hooksRun(), 1, "the hook ran");
        assertEq(token.balanceOf(address(router)), 0, "the router holds nothing");
    }

    /// @dev The hook tried to deliver the nested message and the mediator refused it with its release guard.
    function _assertNestedRefused() internal view {
        assertEq(token.hooksRun(), 1, "the hook ran");
        assertFalse(token.hookOk(), "the nested delivery failed");
        assertEq(bytes4(token.hookReturned()), TokenMediator.ReleaseInProgress.selector);
    }

    /// Claim: a nested delivery is refused, and the message is delivered later with its tip. Shows: the outer message
    /// pays its recipient after a tip of 1 while the nested message is refused with `ReleaseInProgress`; delivered
    /// afterwards, the nested message of 50 pays its recipient 48 after a tip of 2; the router holds nothing. Matters:
    /// the shared release guard of the mediator; no value goes to the failed delivery address.
    function test_aNestedDeliveryIsRefusedAndDeliveredLaterWithItsTip() public {
        uint256 outer = _send(_terms(recipient, 1, 1 ether, 0), 100 ether);
        uint256 nested = _send(_terms(otherRecipient, 1, 2 ether, 0), 50 ether);
        _armReentry(nested);

        _run(outer);
        _assertNestedRefused();
        assertEq(token.balanceOf(recipient), 99 ether, "the outer recipient");
        assertEq(token.balanceOf(reward), 1 ether, "the outer tip");

        _run(nested);
        assertEq(token.balanceOf(otherRecipient), 48 ether, "the nested recipient, later");
        assertEq(token.balanceOf(reward), 3 ether, "both tips");
        assertEq(token.balanceOf(failedDelivery), 0);
        assertEq(token.balanceOf(address(router)), 0, "nothing stays in the router");
    }

    /// Claim: a nested message with data of no known shape is refused, and later handed off whole, as any such callback.
    function test_aNestedDeliveryWithNoKnownShapeIsRefusedAndHandedOffLater() public {
        uint256 outer = _send(_terms(recipient, 1, 1 ether, 0), 100 ether);
        uint256 nested = _send(hex"1234", 50 ether);
        _armReentry(nested);

        _run(outer);
        _assertNestedRefused();

        vm.expectEmit(true, true, false, true, address(router));
        emit DeliveryFailed(address(token), address(0), 50 ether, DeliveryRouter.Reason.InvalidTerms);
        _run(nested);
        assertEq(token.balanceOf(failedDelivery), 50 ether);
        assertEq(token.balanceOf(address(router)), 0);
    }

    /// Claim: a nested legacy message is refused, and later pays its receiver with no tip.
    function test_aNestedLegacyDeliveryIsRefusedAndPaysItsReceiverLater() public {
        uint256 outer = _send(_terms(recipient, 1, 1 ether, 0), 100 ether);
        uint256 nested = _send(abi.encodePacked(otherRecipient), 50 ether);
        _armReentry(nested);

        _run(outer);
        _assertNestedRefused();

        _run(nested);
        assertEq(token.balanceOf(otherRecipient), 50 ether);
        assertEq(token.balanceOf(reward), 1 ether, "only the outer tip");
        assertEq(token.balanceOf(address(router)), 0);
    }

    /// Claim: a nested delivery inside a direct execution is refused too, and the message is delivered directly later
    /// with no tip. Shows: the nested recipient gets the whole 50 on the later direct execution.
    function test_aNestedDeliveryOfADirectExecutionIsRefusedAndDeliveredLater() public {
        uint256 outer = _send(_terms(recipient, 1, 1 ether, 0), 100 ether);
        uint256 nested = _send(_terms(otherRecipient, 1, 2 ether, 0), 50 ether);
        _armReentry(nested);

        _deliverBtoA(outer);
        _assertNestedRefused();

        _deliverBtoA(nested);
        assertEq(token.balanceOf(otherRecipient), 50 ether, "the whole nested value, later");
        assertEq(token.balanceOf(reward), 0, "no tip");
        assertEq(token.balanceOf(address(router)), 0);
    }

    /// Claim: only the mediator reenters the callback. Shows: a stranger that calls `onTokenBridged` during a delivery
    /// still gets `NotMediator`.
    function test_aStrangerStillCannotCallTheCallbackWhileADeliveryRuns() public {
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(DeliveryRouter.NotMediator.selector, bob));
        router.onTokenBridged(address(token), 1 ether, "");
    }
}
