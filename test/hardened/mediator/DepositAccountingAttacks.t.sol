// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MockERC20} from "../../mocks/MockERC20.sol";
import {FeeOnTransferToken} from "../../mocks/FeeOnTransferToken.sol";
import {BridgedToken} from "../../../src/hardened/mediator/BridgedToken.sol";
import {TokenFactory} from "../../../src/hardened/mediator/TokenFactory.sol";
import {TokenMediator} from "../../../src/hardened/mediator/TokenMediator.sol";
import {TokenReader} from "../../../src/hardened/mediator/TokenReader.sol";
import {MediatorFixture, MockAMB, HookToken} from "./utils/MediatorSupport.sol";
import {LazyToken, PhantomTransferToken, WordDecimalsToken} from "./utils/AttackMocks.sol";

/// @notice Attacks on the deposit accounting of the token mediator, of the classes that hit Qubit (2022: a deposit of
/// the zero-address "native" token minted on the other side with nothing locked) and Meter (2022: a deposit path that
/// trusted the token to have moved funds). The goal of every attempt is a mint (or an unlock) on the other chain with
/// no real deposit behind it, or a record that is larger than what the mediator holds.
///
/// Each test is one concrete attempt against the real mediators and the mock bridges of `MediatorFixture`. It asserts
/// the exact error, or the exact balances and records afterwards. None succeeds.
contract DepositAccountingAttacksTest is MediatorFixture {
    address internal attacker = makeAddr("attacker");

    function _selector(MockAMB amb, uint256 index) internal view returns (bytes4) {
        return _selectorOf(amb.messageAt(index).data);
    }

    // ------------------------------------------------------------------------------------------------ D1: zero address

    /// Attack (Qubit): deposit the zero-address token, as if it stood for the native coin, with every entry. Rejected:
    /// the zero address has no code, so reading its balance reverts with no data. No message is sent and no record is
    /// written. `onTokenTransfer` from the zero address fails the same way.
    function test_D1_theZeroAddressTokenIsRefusedByEveryEntry() public {
        uint256 sent = ambA.sentCount();
        vm.startPrank(attacker);
        vm.expectRevert(bytes(""));
        mediatorA.relayTokens(address(0), attacker, 1 ether);
        vm.expectRevert(bytes(""));
        mediatorA.relayTokens(address(0), 1 ether);
        vm.expectRevert(bytes(""));
        mediatorA.relayTokensAndCall(address(0), attacker, 1 ether, "", 100_000);
        vm.stopPrank();
        vm.prank(address(0));
        vm.expectRevert(bytes(""));
        mediatorA.onTokenTransfer(attacker, 1 ether, "");

        assertEq(ambA.sentCount(), sent, "no message");
        assertEq(mediatorA.mediatorBalance(address(0)), 0);
        assertFalse(mediatorA.isTokenRegistered(address(0)));
    }

    // ------------------------------------------------------------------------------------------------ D2: native coin

    /// Attack: deposit the native coin to the mediator, with a plain transfer and with a relay call that carries coin.
    /// Rejected: the mediator has no payable entry, so both calls fail and the coin stays with the attacker.
    function test_D2_theMediatorTakesNoNativeCoin() public {
        vm.deal(attacker, 2 ether);
        vm.startPrank(attacker);
        (bool plain,) = address(mediatorA).call{value: 1 ether}("");
        (bool relay,) = address(mediatorA).call{value: 1 ether}(
            abi.encodeWithSignature("relayTokens(address,address,uint256)", address(tokenA), attacker, 1 ether)
        );
        vm.stopPrank();
        assertFalse(plain);
        assertFalse(relay);
        assertEq(address(mediatorA).balance, 0);
        assertEq(attacker.balance, 2 ether);
        assertEq(ambA.sentCount(), 0);
    }

    // ------------------------------------------------------------------------------------------------ D3: fee on transfer

    /// Attack: a token that burns 1% of every transfer, deposited by two users, then both return trips. If the mediator
    /// counted the named amount (100) instead of what arrived (99), the copies would exceed the lock and the last user
    /// out could not be paid. Result: each deposit records 99 and mints 99; both return trips release 99 (98.01 arrive
    /// after the token's own fee); the mediator ends holding 0 with a record of 0, and no release fails.
    function test_D3_aFeeOnTransferTokenRecordsWhatArrivedAndEveryoneGetsOut() public {
        FeeOnTransferToken fot = new FeeOnTransferToken("Fee", "FEE");
        fot.mint(alice, 100 ether);
        fot.mint(bob, 100 ether);
        vm.prank(alice);
        fot.approve(address(mediatorA), type(uint256).max);
        vm.prank(bob);
        fot.approve(address(mediatorA), type(uint256).max);

        _bridgeAtoB(alice, address(fot), alice, 100 ether);
        _bridgeAtoB(bob, address(fot), bob, 100 ether);
        address copy = _copyOf(address(fot));
        assertEq(mediatorA.mediatorBalance(address(fot)), 198 ether, "the record is what arrived");
        assertEq(fot.balanceOf(address(mediatorA)), 198 ether);
        assertEq(IERC20(copy).balanceOf(alice), 99 ether);
        assertEq(IERC20(copy).balanceOf(bob), 99 ether);

        _bridgeBtoA(alice, copy, alice, 99 ether);
        _bridgeBtoA(bob, copy, bob, 99 ether);
        assertEq(fot.balanceOf(alice), 98.01 ether);
        assertEq(fot.balanceOf(bob), 98.01 ether);
        assertEq(fot.balanceOf(address(mediatorA)), 0);
        assertEq(mediatorA.mediatorBalance(address(fot)), 0);
        assertEq(IERC20(copy).totalSupply(), 0);
    }

    // ------------------------------------------------------------------------------------------------ D4: a lazy token

    /// Attack (Meter): a token whose `transferFrom` returns true and moves nothing, with 50 of it already sitting in
    /// the mediator from a plain transfer, so the balance check has something to "see". Rejected: the mediator measures
    /// the change of its balance during the pull (0) and refuses with `ZeroAmount`. No message, no record, and the 50
    /// stay unrecorded.
    function test_D4_aTokenThatMovesNothingCannotRecordADeposit() public {
        LazyToken lazy = new LazyToken();
        lazy.mint(attacker, 100 ether);
        vm.prank(attacker);
        lazy.transfer(address(mediatorA), 50 ether);

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(TokenMediator.ZeroAmount.selector));
        mediatorA.relayTokens(address(lazy), attacker, 50 ether);

        assertEq(ambA.sentCount(), 0);
        assertEq(mediatorA.mediatorBalance(address(lazy)), 0);
        assertEq(lazy.balanceOf(address(mediatorA)), 50 ether);
    }

    // ------------------------------------------------------------------------------------------------ D5: hooks in the pull

    /// Attack: double counting across `relayTokens` and `relayTokensAndCall`. A token with a hook calls
    /// `relayTokensAndCall` on the mediator from inside the `transferFrom` of a `relayTokens`, hoping both relays count
    /// the same 100 that arrived. Rejected: the inner relay reverts with `ReentrancyGuardReentrantCall`; there is one
    /// message and the record is 100.
    function test_D5a_aRelayInsideThePullOfAnotherRelayIsRefused() public {
        HookToken hook = new HookToken();
        hook.mint(alice, 100 ether);
        vm.prank(alice);
        hook.approve(address(mediatorA), type(uint256).max);
        hook.arm(
            address(mediatorA),
            abi.encodeCall(TokenMediator.relayTokensAndCall, (address(hook), attacker, 100 ether, "", 100_000))
        );

        vm.prank(alice);
        mediatorA.relayTokens(address(hook), bob, 100 ether);

        assertFalse(hook.hookOk(), "the inner relay failed");
        assertEq(hook.hookReturned(), abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector));
        assertEq(ambA.sentCount(), 1, "one message");
        assertEq(mediatorA.mediatorBalance(address(hook)), 100 ether, "counted once");
        assertEq(hook.balanceOf(address(mediatorA)), 100 ether);
    }

    /// Attack: the same double count through the ERC-677 entry. During the pull of a `relayTokensAndCall`, the token
    /// calls `onTokenTransfer(alice, 100, "")` on the mediator, as tokens that notify every receiver do. At that moment
    /// the balance already shows the 100 and the record does not, so the balance check of `onTokenTransfer` alone
    /// would pass. Result: the mediator answers true and relays nothing during a pull; one message, record 100.
    function test_D5b_anErc677NotificationDuringThePullIsNotASecondDeposit() public {
        HookToken hook = new HookToken();
        hook.mint(alice, 100 ether);
        vm.prank(alice);
        hook.approve(address(mediatorA), type(uint256).max);
        hook.setCallMediator(true);

        vm.prank(alice);
        mediatorA.relayTokensAndCall(address(hook), bob, 100 ether, hex"01", 100_000);

        assertTrue(hook.hookOk(), "onTokenTransfer answered");
        assertEq(abi.decode(hook.hookReturned(), (bool)), true);
        assertEq(ambA.sentCount(), 1, "one message");
        assertEq(_selector(ambA, 0), TokenMediator.deployAndHandleBridgedTokensAndCall.selector);
        assertEq(mediatorA.mediatorBalance(address(hook)), 100 ether, "counted once");
    }

    // ------------------------------------------------------------------------------------------------ D6: a phantom ERC-677

    /// Attack (Meter): a token's ERC-677 entry reports a transfer to the mediator that never happened. Rejected:
    /// `UnbackedTransfer(token, 100, 0)`. With 30 of the token sitting unrecorded in the mediator, a phantom report of 100
    /// is refused with `UnbackedTransfer(token, 100, 30)`, and a phantom report of 30 goes through: a token can only
    /// spend unrecorded balance OF ITSELF, which only its own holders or the attacker put there. The record never passes
    /// what the mediator holds.
    function test_D6_aPhantomTransferCanOnlyClaimTheTokensOwnUnrecordedBalance() public {
        PhantomTransferToken phantom = new PhantomTransferToken();
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(TokenMediator.UnbackedTransfer.selector, address(phantom), 100 ether, 0));
        phantom.phantomTransferAndCall(address(mediatorA), 100 ether, "");

        phantom.mint(address(mediatorA), 30 ether);
        vm.prank(attacker);
        vm.expectRevert(
            abi.encodeWithSelector(TokenMediator.UnbackedTransfer.selector, address(phantom), 100 ether, 30 ether)
        );
        phantom.phantomTransferAndCall(address(mediatorA), 100 ether, "");

        vm.prank(attacker);
        phantom.phantomTransferAndCall(address(mediatorA), 30 ether, "");
        assertEq(mediatorA.mediatorBalance(address(phantom)), 30 ether);
        assertEq(phantom.balanceOf(address(mediatorA)), 30 ether, "the record equals what is held");

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(TokenMediator.UnbackedTransfer.selector, address(phantom), 1, 0));
        phantom.phantomTransferAndCall(address(mediatorA), 1, "");
    }

    // ------------------------------------------------------------------------------------------------ D7: copies sent back

    /// Attack: bridged copies pushed into the mediator on chain B with a plain transfer, then "announced" by calling
    /// `onTokenTransfer` directly, as if they were a deposit. Rejected: the caller is the token, so an account calling
    /// it names itself as the token, and an account with no code has no balance to read (revert with no data). The 10
    /// copies stay where the attacker put them, unrecorded and unburned. A real relay of the copy burns exactly what it
    /// pulls and asks for an unlock (`handleNativeTokens`), never a mint: the native token is never treated as new.
    function test_D7_copiesPushedIntoTheMediatorCannotBeAnnounced() public {
        _bridgeAtoB(alice, address(tokenA), alice, 100 ether);
        address copy = _copyOf(address(tokenA));
        vm.prank(alice);
        IERC20(copy).transfer(attacker, 10 ether);
        vm.prank(attacker);
        IERC20(copy).transfer(address(mediatorB), 10 ether);

        vm.prank(attacker);
        vm.expectRevert(bytes(""));
        mediatorB.onTokenTransfer(attacker, 10 ether, abi.encodePacked(attacker));
        assertEq(ambB.sentCount(), 0, "no message");
        assertEq(IERC20(copy).balanceOf(address(mediatorB)), 10 ether, "the pushed copies sit there");

        vm.startPrank(alice);
        IERC20(copy).approve(address(mediatorB), type(uint256).max);
        mediatorB.relayTokens(copy, alice, 5 ether);
        vm.stopPrank();
        assertEq(_selector(ambB, 0), TokenMediator.handleNativeTokens.selector, "an unlock, not a mint");
        assertEq(IERC20(copy).totalSupply(), 95 ether, "exactly the 5 relayed were burned");
        assertEq(IERC20(copy).balanceOf(address(mediatorB)), 10 ether, "the pushed 10 were not burned for alice");
        assertEq(mediatorA.mediatorBalance(address(tokenA)), 100 ether);
    }

    // ------------------------------------------------------------------------------------------------ D8: a lookalike copy

    /// Attack: a bridged copy that the mediator's factory did not deploy. The attacker deploys its own `TokenFactory`
    /// (naming itself as the mediator) and makes a genuine `BridgedToken` with the name and symbol of the real copy of
    /// `tokenA` ("Token A from Chain A", "zTKA"), mints itself a million, and relays them from chain B, hoping chain A
    /// unlocks `tokenA`. Rejected in effect: chain B does not know the lookalike as a copy, so it locks it as a native
    /// token of chain B and asks chain A to deploy a copy OF THE LOOKALIKE. Chain A mints that new copy; the 100 locked
    /// `tokenA` and their record do not move, and the attacker gets no `tokenA`.
    function test_D8_aLookalikeCopyFromAnotherFactoryUnlocksNothing() public {
        _bridgeAtoB(alice, address(tokenA), alice, 100 ether);
        address realCopy = _copyOf(address(tokenA));

        vm.startPrank(attacker);
        TokenFactory fakeFactory = new TokenFactory(attacker, "Chain A");
        address lookalike = fakeFactory.deploy("Token A from Chain A", "zTKA", 18, CHAIN_A, address(tokenA));
        BridgedToken(lookalike).mint(attacker, 1_000_000 ether);
        IERC20(lookalike).approve(address(mediatorB), type(uint256).max);
        vm.stopPrank();
        assertEq(BridgedToken(lookalike).name(), BridgedToken(realCopy).name(), "same name as the real copy");
        assertEq(BridgedToken(lookalike).symbol(), BridgedToken(realCopy).symbol(), "same symbol");
        assertTrue(lookalike != realCopy);

        vm.prank(attacker);
        mediatorB.relayTokens(lookalike, attacker, 1_000_000 ether);
        uint256 index = _lastIndexB();
        assertEq(_selector(ambB, index), TokenMediator.deployAndHandleBridgedTokens.selector, "a mint of a new copy");
        assertEq(mediatorB.nativeTokenAddress(lookalike), address(0), "chain B does not know it as a copy");
        assertEq(mediatorB.mediatorBalance(lookalike), 1_000_000 ether, "locked as a native token of chain B");
        (bool ok,) = _deliverBtoA(index);
        assertTrue(ok);

        address copyOfLookalike = mediatorA.bridgedTokenAddress(lookalike);
        assertEq(BridgedToken(copyOfLookalike).name(), "Token A from Chain A from Chain B");
        assertEq(IERC20(copyOfLookalike).balanceOf(attacker), 1_000_000 ether);
        assertEq(tokenA.balanceOf(attacker), 0, "no tokenA");
        assertEq(tokenA.balanceOf(address(mediatorA)), 100 ether, "the lock of tokenA is whole");
        assertEq(mediatorA.mediatorBalance(address(tokenA)), 100 ether);
    }

    // ------------------------------------------------------------------------------------------------ D9: identity

    /// Attack: a token on chain A that claims the identity of `tokenA`: the same name and symbol, so its copy on chain B
    /// gets the same name as the real copy. The attacker bridges 1,000 of it and returns them, hoping the return unlocks
    /// `tokenA`. Result: the copy sits at another address (the address is computed from the native token address,
    /// not from its name), and the return trip asks for and releases the fake token only. `tokenA` and its record do
    /// not move.
    function test_D9_aTokenWithAnotherTokensNameGetsItsOwnCopyAndUnlocksOnlyItself() public {
        _bridgeAtoB(alice, address(tokenA), alice, 100 ether);
        MockERC20 fake = new MockERC20("Token A", "TKA");
        fake.mint(attacker, 1_000 ether);
        vm.prank(attacker);
        fake.approve(address(mediatorA), type(uint256).max);

        _bridgeAtoB(attacker, address(fake), attacker, 1_000 ether);
        address fakeCopy = _copyOf(address(fake));
        assertTrue(fakeCopy != _copyOf(address(tokenA)), "another copy");
        assertEq(BridgedToken(fakeCopy).name(), BridgedToken(_copyOf(address(tokenA))).name(), "the same name");

        uint256 index = _bridgeBtoA(attacker, fakeCopy, attacker, 1_000 ether);
        bytes memory payload = ambB.messageAt(index).data;
        (address unlocked,,) = abi.decode(_tail(payload), (address, address, uint256));
        assertEq(unlocked, address(fake), "the return trip names the fake token");
        assertEq(fake.balanceOf(attacker), 1_000 ether);
        assertEq(tokenA.balanceOf(attacker), 0);
        assertEq(tokenA.balanceOf(address(mediatorA)), 100 ether);
        assertEq(mediatorA.mediatorBalance(address(tokenA)), 100 ether);
    }

    function _tail(bytes memory payload) internal pure returns (bytes memory out) {
        out = new bytes(payload.length - 4);
        for (uint256 i = 0; i < out.length; i++) {
            out[i] = payload[i + 4];
        }
    }

    // ------------------------------------------------------------------------------------------------ D10: decimals

    /// Attack: decimals tricks. A token says 6 decimals on its first relay and 18 later, hoping one side scales amounts.
    /// Result: amounts are raw integers on both sides: two relays of 1,000,000 units mint 2,000,000 units, the copy keeps
    /// the 6 decimals of its first message, and the record is 2,000,000. A token whose `decimals()` does not fit a byte
    /// (256) is refused on its first relay with `DecimalsOutOfRange(token, 256)`, so no copy with wrong metadata exists.
    function test_D10_decimalsNeverScaleAmountsAndAnOutOfRangeValueIsRefused() public {
        WordDecimalsToken shifty = new WordDecimalsToken("Shifty", "SHF", 6);
        shifty.mint(alice, 2_000_000);
        _bridgeAtoB(alice, address(shifty), bob, 1_000_000);
        shifty.setDecimals(18);
        _bridgeAtoB(alice, address(shifty), bob, 1_000_000);
        address copy = _copyOf(address(shifty));
        assertEq(BridgedToken(copy).decimals(), 6, "the copy keeps its first decimals");
        assertEq(IERC20(copy).balanceOf(bob), 2_000_000, "raw units, not scaled");
        assertEq(mediatorA.mediatorBalance(address(shifty)), 2_000_000);
        assertEq(shifty.balanceOf(address(mediatorA)), 2_000_000);

        WordDecimalsToken wide = new WordDecimalsToken("Wide", "WIDE", 256);
        wide.mint(alice, 1_000);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(TokenReader.DecimalsOutOfRange.selector, address(wide), 256));
        mediatorA.relayTokens(address(wide), bob, 1_000);
        assertEq(wide.balanceOf(alice), 1_000, "the tokens stay with alice");
        assertEq(mediatorA.mediatorBalance(address(wide)), 0);
    }
}
