// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TokenMediator} from "../../../src/hardened/mediator/TokenMediator.sol";
import {ExactGasCall} from "../../../src/hardened/mediator/ExactGasCall.sol";
import {BoundScheduleLib} from "../../../src/hardened/mediator/BoundScheduleLib.sol";
import {DeliveryRouter} from "../../../src/hardened/mediator/DeliveryRouter.sol";
import {ITokenMediator} from "../../../src/hardened/mediator/ITokenMediator.sol";
import {IWETH} from "../../../src/hardened/mediator/IWETH.sol";
import {MockERC20} from "../../mocks/MockERC20.sol";
import {MockWrappedNative} from "../../mocks/MockWrappedNative.sol";
import {MediatorBuild} from "../utils/MediatorBuild.sol";
import {
    MediatorFixture,
    MockAMB,
    RecordingReceiver,
    DenyListToken,
    HookToken,
    TEST_CALLBACK_GAS
} from "./utils/MediatorSupport.sol";

/// @notice Exposes the schedule of the forgery bound (`BoundScheduleLib.scheduledShareBps`) to the tests.
contract ScheduleHarness {
    function shareAt(uint256 ageWindows, uint256 floorBps) external pure returns (uint256) {
        return BoundScheduleLib.scheduledShareBps(ageWindows, floorBps);
    }
}

/// @notice A receiver whose callback executes a pending message on the bridge of the mediator, so the release of that
/// message would run inside the payout of a queued release.
contract NestingReceiver {
    MockAMB public bridge;
    MockAMB public source;
    uint256 public index;
    bool public armed;

    function arm(MockAMB bridge_, MockAMB source_, uint256 index_) external {
        bridge = bridge_;
        source = source_;
        index = index_;
        armed = true;
    }

    function onTokenBridged(address, uint256, bytes calldata) external {
        if (!armed) return;
        bridge.executeMessage(bridge.proofOf(source, index));
    }
}

/// @notice A receiver whose callback calls `releaseQueued` on the mediator that pays it, for a chosen token.
contract QueuePayingReceiver {
    address public queueToken;

    function setQueueToken(address token) external {
        queueToken = token;
    }

    function onTokenBridged(address, uint256, bytes calldata) external {
        TokenMediator(msg.sender).releaseQueued(queueToken, 10);
    }
}

/// @notice The forgery bound of `TokenMediator` (docs/decisions/2026-11-25-forgery-bound-design.md): per token
/// and per window, a release pays at most `boundShareBps` of the snapshot of its record (a native token) or of its
/// supply (a bridged copy), and the excess waits in a first-in-first-out queue that anyone pays with `releaseQueued`.
contract TokenMediatorBoundTest is MediatorFixture {
    uint256 internal constant SHARE_BPS = 1_000; // 10%
    uint256 internal constant WINDOW = 1 days;
    /// @dev Old enough for the floor share (day 510 on the schedule), so the floor is the share in force.
    uint256 internal constant SEED_AGE_WINDOWS = 511;
    /// @dev K of the decision of 2026-12-04: an inflow counts toward the base once it is 7 full windows old.
    uint256 internal constant MATURITY_WINDOWS = 7;

    uint256 private _nextMessage;

    function setUp() public override {
        _deployMediators(_boundTerms(), _boundTerms());
        tokenA = new MockERC20("Token A", "TKA");
        tokenA.mint(alice, 1_000_000 ether);
        vm.prank(alice);
        tokenA.approve(address(mediatorA), type(uint256).max);
        _seedAges();
    }

    /// @dev The schedule caps a token by its age from its first relay, so every token here starts 511 days old, at the
    /// floor share of 10% that these tests assume. Both sides are seeded with one unit: the native token is locked and
    /// released back, the copy is minted and burned back, so the balances the tests see are unchanged.
    function _seedAges() private {
        uint256 start = block.timestamp;
        _lockNow(1);
        _mint(address(tokenA), alice, 1);
        vm.warp(start + SEED_AGE_WINDOWS * WINDOW);
        _release(address(tokenA), alice, 1);
        address copy = mediatorB.bridgedTokenAddress(address(tokenA));
        vm.startPrank(alice);
        MockERC20(copy).approve(address(mediatorB), type(uint256).max);
        mediatorB.relayTokens(copy, 1);
        vm.stopPrank();
        _nextWindow();
    }

    function _boundTerms() internal pure returns (TokenMediator.MediatorTerms memory terms) {
        terms.boundShareBps = SHARE_BPS;
        terms.boundWindowSeconds = WINDOW;
    }

    // ---------------------------------------------------------------- helpers

    /// @dev Alice locks `value` of token A on chain A, so the record of mediator A grows, and the clock moves on until
    /// the deposit is a full window old, so it counts toward the base of the bound. The message is not delivered.
    function _lock(uint256 value) internal {
        _lockNow(value);
        _mature();
    }

    /// @dev Alice locks `value` of token A on chain A, and the clock stays: the deposit does not count toward the base
    /// of the bound in this window or the next.
    function _lockNow(uint256 value) internal {
        vm.prank(alice);
        mediatorA.relayTokens(address(tokenA), alice, value);
    }

    function _nextId() internal returns (bytes32) {
        return keccak256(abi.encode("bound test message", _nextMessage++));
    }

    function _nextIdPeek() internal view returns (bytes32) {
        return keccak256(abi.encode("bound test message", _nextMessage));
    }

    /// @dev A message of mediator B that releases `value` of a native token of chain A to `recipient`.
    function _release(address token, address recipient, uint256 value) internal returns (bytes32 id) {
        id = _nextId();
        (bool ok, bytes memory returned) = ambA.execute(
            address(mediatorA),
            abi.encodeCall(TokenMediator.handleNativeTokens, (token, recipient, value)),
            address(mediatorB),
            bytes32(CHAIN_B),
            id,
            gasleft()
        );
        _bubble(ok, returned);
    }

    function _releaseWithCall(address recipient, uint256 value, bytes memory data, uint256 callbackGas)
        internal
        returns (bytes32 id)
    {
        id = _nextId();
        (bool ok, bytes memory returned) = ambA.execute(
            address(mediatorA),
            abi.encodeCall(
                TokenMediator.handleNativeTokensAndCall, (address(tokenA), recipient, value, data, callbackGas)
            ),
            address(mediatorB),
            bytes32(CHAIN_B),
            id,
            gasleft()
        );
        _bubble(ok, returned);
    }

    /// @dev A message of mediator A that mints `value` of the copy of `native` to `recipient` on chain B, deploying the
    /// copy when it does not exist.
    function _mint(address native, address recipient, uint256 value) internal returns (bytes32 id) {
        id = _nextId();
        (bool ok, bytes memory returned) = ambB.execute(
            address(mediatorB),
            abi.encodeCall(
                TokenMediator.deployAndHandleBridgedTokens, (native, "Token A", "TKA", 18, recipient, value)
            ),
            address(mediatorA),
            bytes32(CHAIN_A),
            id,
            gasleft()
        );
        _bubble(ok, returned);
    }

    /// @dev A message of mediator A that mints `value` of the copy of `native` to `recipient` on chain B with a call,
    /// deploying the copy when it does not exist.
    function _mintWithCall(address native, address recipient, uint256 value) internal returns (bytes32 id) {
        id = _nextId();
        (bool ok, bytes memory returned) = ambB.execute(
            address(mediatorB),
            abi.encodeCall(
                TokenMediator.deployAndHandleBridgedTokensAndCall,
                (native, "Token A", "TKA", 18, recipient, value, "", TEST_CALLBACK_GAS)
            ),
            address(mediatorA),
            bytes32(CHAIN_A),
            id,
            gasleft()
        );
        _bubble(ok, returned);
    }

    function _bubble(bool ok, bytes memory returned) private pure {
        if (!ok) {
            assembly {
                revert(add(returned, 32), mload(returned))
            }
        }
    }

    function _nextWindow() internal {
        vm.warp((block.timestamp / WINDOW + 1) * WINDOW);
    }

    /// @dev Moves to the start of the 8th window from now, so every deposit and mint so far is at least 7 full windows
    /// old and counts toward the base of the bound.
    function _mature() internal {
        vm.warp((block.timestamp / WINDOW + MATURITY_WINDOWS + 1) * WINDOW);
    }

    function _lockFrom(address from, uint256 value) internal {
        tokenA.mint(from, value);
        vm.startPrank(from);
        tokenA.approve(address(mediatorA), type(uint256).max);
        mediatorA.relayTokens(address(tokenA), from, value);
        vm.stopPrank();
    }

    function _token() internal view returns (address) {
        return address(tokenA);
    }

    function _denyToken(uint256 locked) internal returns (DenyListToken deny) {
        deny = new DenyListToken();
        deny.mint(alice, locked + 1);
        vm.startPrank(alice);
        deny.approve(address(mediatorA), type(uint256).max);
        mediatorA.relayTokens(address(deny), alice, 1);
        vm.stopPrank();
        vm.warp(block.timestamp + SEED_AGE_WINDOWS * WINDOW);
        _release(address(deny), alice, 1);
        vm.prank(alice);
        mediatorA.relayTokens(address(deny), alice, locked);
        _mature();
    }

    function releaseExternal(address token, address recipient, uint256 value) external {
        _release(token, recipient, value);
    }

    function deployWith(TokenMediator.MediatorTerms memory terms) external returns (TokenMediator) {
        return MediatorBuild.deploy(terms, "Chain B");
    }

    // ---------------------------------------------------------------- terms

    /// Claim: the bound is a term with no default: a share of zero or above the whole, and a window of zero, are
    /// refused. Shows: each reverts with `InvalidBound`; the whole (10,000) and one second are accepted, and both read
    /// back. Matters: rule 1, one immutable rule; a mediator with no bound cannot be deployed by accident.
    function test_terms_refuseAShareOfZeroOrAboveTheWholeAndAWindowOfZero() public {
        uint256[3] memory shares = [uint256(0), 10_001, 1_000];
        uint256[3] memory windows = [uint256(1 days), 1 days, 0];
        for (uint256 i = 0; i < 3; i++) {
            TokenMediator.MediatorTerms memory terms;
            terms.bridge = address(ambA);
            terms.remoteMediator = address(mediatorB);
            terms.boundShareBps = shares[i];
            terms.boundWindowSeconds = windows[i];
            vm.expectRevert(abi.encodeWithSelector(TokenMediator.InvalidBound.selector, shares[i], windows[i]));
            this.deployWith(terms);
        }
        TokenMediator.MediatorTerms memory whole;
        whole.bridge = address(ambA);
        whole.remoteMediator = address(mediatorB);
        whole.boundShareBps = 10_000;
        whole.boundWindowSeconds = 1;
        TokenMediator deployed = this.deployWith(whole);
        assertEq(deployed.boundShareBps(), 10_000);
        assertEq(deployed.boundWindowSeconds(), 1);
        assertEq(mediatorA.boundShareBps(), SHARE_BPS);
        assertEq(mediatorA.BOUND_MATURITY_WINDOWS(), MATURITY_WINDOWS, "K = 7, a constant");
        assertEq(mediatorA.boundWindowSeconds(), WINDOW);
    }

    // ---------------------------------------------------------------- native tokens

    /// Claim: a release within the allowance pays at once, as before the bound. Shows: 100 of a record of 1,000 at 10%
    /// is paid, nothing queues, and the window has nothing left. Matters: the common case is unchanged.
    function test_native_aReleaseWithinTheAllowancePaysAtOnce() public {
        _lock(1_000 ether);
        assertEq(mediatorA.allowanceRemaining(_token()), 100 ether, "the view before the window opens");
        _release(_token(), bob, 100 ether);
        assertEq(tokenA.balanceOf(bob), 100 ether);
        assertEq(mediatorA.queueLength(_token()), 0);
        assertEq(mediatorA.allowanceRemaining(_token()), 0);
        assertEq(mediatorA.mediatorBalance(_token()), 900 ether);
    }

    /// Claim: the allowance is a snapshot at the first release of the window; deposits during the window do not raise
    /// it. Shows: 50 of an allowance of 100 is used, 1,000 more is locked, and a release of 100 pays 50 and queues 50.
    /// Matters: rule 2.
    function test_native_depositsDuringTheWindowDoNotRaiseTheAllowance() public {
        _lock(1_000 ether);
        _release(_token(), bob, 50 ether);
        _lockNow(1_000 ether);
        assertEq(mediatorA.allowanceRemaining(_token()), 50 ether);
        bytes32 id = _nextIdPeek();
        vm.expectEmit(address(mediatorA));
        emit TokenMediator.ReleaseQueued(_token(), carol, 50 ether, id, 0);
        _release(_token(), carol, 100 ether);
        assertEq(tokenA.balanceOf(carol), 50 ether, "the part within the allowance is paid");
        assertEq(mediatorA.queueLength(_token()), 1);
        assertEq(mediatorA.queuedTotal(_token()), 50 ether);
    }

    /// Claim: the excess of a release queues and is paid over later windows, partially when an entry is larger than
    /// one window allows, and the record keeps what the queue owes until it is paid. Shows: 300 of a record of 1,000
    /// pays 100 and queues 200; the same window pays nothing more; then 90 (10% of 900), 81 (10% of 810) and the last
    /// 29. Matters: rules 2, 4 and 5; the queue is part of `mediatorBalance`.
    function test_native_theExcessQueuesAndIsPaidOverLaterWindows() public {
        _lock(1_000 ether);
        bytes32 id = _release(_token(), bob, 300 ether);
        assertEq(tokenA.balanceOf(bob), 100 ether);
        assertEq(mediatorA.mediatorBalance(_token()), 900 ether, "the record keeps the queued 200");
        assertEq(mediatorA.queuedTotal(_token()), 200 ether);

        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(bob), 100 ether, "the window is used up");

        _nextWindow();
        vm.expectEmit(address(mediatorA));
        emit TokenMediator.QueuedReleasePaid(_token(), bob, 90 ether, id, 110 ether);
        vm.prank(carol);
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(bob), 190 ether);
        assertEq(mediatorA.queuedTotal(_token()), 110 ether);

        _nextWindow();
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(bob), 271 ether);

        _nextWindow();
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(bob), 300 ether);
        assertEq(mediatorA.queueLength(_token()), 0);
        assertEq(mediatorA.queuedTotal(_token()), 0);
        assertEq(mediatorA.mediatorBalance(_token()), 700 ether);
        assertEq(tokenA.balanceOf(address(mediatorA)), 700 ether);
        assertEq(mediatorA.allowanceRemaining(_token()), 72.9 ether - 29 ether, "10% of 729, less 29");
    }

    /// Claim: the queue is first in, first out, and a new release never overtakes it, even when the window could pay
    /// it. Shows: bob queues 100, carol 10, then in a new window dave asks 5 with an allowance of 90 and queues too;
    /// the payer pays 90 to bob and stops; the next window pays bob 10, carol 10 and dave 5, in that order.
    /// Matters: rule 5, an honest user queued earlier is paid before a later release, forged or not.
    function test_native_theQueueIsFirstInFirstOutAndNothingOvertakesIt() public {
        _lock(1_000 ether);
        _release(_token(), bob, 200 ether);
        _release(_token(), carol, 10 ether);
        _nextWindow();
        assertEq(mediatorA.allowanceRemaining(_token()), 90 ether);
        _release(_token(), dave, 5 ether);
        assertEq(tokenA.balanceOf(dave), 0, "dave waits behind the queue");
        assertEq(mediatorA.queueLength(_token()), 3);

        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(bob), 190 ether);
        assertEq(tokenA.balanceOf(carol), 0);
        assertEq(tokenA.balanceOf(dave), 0);

        _nextWindow();
        mediatorA.releaseQueued(_token(), 1);
        assertEq(tokenA.balanceOf(bob), 200 ether, "one entry per call when asked");
        assertEq(tokenA.balanceOf(carol), 0);
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(carol), 10 ether);
        assertEq(tokenA.balanceOf(dave), 5 ether);
        assertEq(mediatorA.queueLength(_token()), 0);
    }

    /// Claim: `releaseParked` pays only a parked entry. Shows: with two plain entries queued and the window open, a retry
    /// aimed at the second entry (queued, never refused) reverts with `NotParked`, pays nothing, and keeps both entries.
    /// Matters: without the check, the retry pays an entry ahead of the head and moves the head past the entries still
    /// waiting, which strands them in the queued total (mutation M-40 of docs/audit/forgery-bound-mutations.md).
    function test_native_aRetryOfAnEntryThatIsNotParkedRevertsAndPaysNothing() public {
        _lock(1_000 ether);
        _release(_token(), bob, 200 ether);
        _release(_token(), carol, 10 ether);
        assertEq(mediatorA.queueLength(_token()), 2, "both releases wait in the queue");
        _nextWindow();
        assertEq(mediatorA.allowanceRemaining(_token()), 90 ether, "the window would pay carol");

        vm.expectRevert(abi.encodeWithSelector(TokenMediator.NotParked.selector, _token(), 1));
        mediatorA.releaseParked(_token(), 1);
        assertEq(tokenA.balanceOf(carol), 0, "carol is not paid out of order");
        assertEq(mediatorA.queueLength(_token()), 2, "the queue keeps both entries");
        assertEq(mediatorA.allowanceRemaining(_token()), 90 ether, "the window keeps its allowance");
        _assertBooks(_token());
    }

    /// Claim: the allowance rounds up, so a record too small for the share still leaves over time. Shows: a record of 5
    /// wei at 10% allows 1 wei per window, and a release of all 5 is paid 1 wei per window.
    /// Matters: rounding at small balances (test plan); a rounded-down allowance of zero would hold them for good.
    function test_native_anAllowanceRoundsUpSoASmallRecordLeavesOverTime() public {
        _lock(5);
        _release(_token(), bob, 5);
        assertEq(tokenA.balanceOf(bob), 1);
        for (uint256 i = 2; i <= 5; i++) {
            _nextWindow();
            mediatorA.releaseQueued(_token(), 10);
            assertEq(tokenA.balanceOf(bob), i);
        }
        assertEq(mediatorA.queueLength(_token()), 0);
        assertEq(mediatorA.mediatorBalance(_token()), 0);
    }

    /// Claim: a release above the record less what the queue owes is refused, as before. Shows: with 200 queued of a
    /// record of 900, a release of 701 reverts with `InsufficientMediatorBalance(token, 700, 701)`.
    /// Matters: the queue cannot owe more than the mediator holds (sum of queue <= mediatorBalance).
    function test_native_aReleaseCannotTakeWhatTheQueueOwes() public {
        _lock(1_000 ether);
        _release(_token(), bob, 300 ether);
        vm.expectRevert(
            abi.encodeWithSelector(TokenMediator.InsufficientMediatorBalance.selector, _token(), 700 ether, 701 ether)
        );
        this.releaseExternal(_token(), carol, 701 ether);
    }

    /// Claim: a zero release pays nothing and never queues, even behind a queue. Shows: with an entry queued, a release
    /// of 0 adds no entry. Matters: an entry of zero at the head would never be paid and would hold the queue for good.
    function test_native_aZeroReleaseNeverQueues() public {
        _lock(1_000 ether);
        _release(_token(), bob, 300 ether);
        _release(_token(), carol, 0);
        assertEq(mediatorA.queueLength(_token()), 1);
    }

    /// Claim: a token that refuses the payout of a queued entry parks the entry, and the record keeps what it owes. Shows:
    /// a deny-list token queues 200 for bob; in the next window bob is denied, so the payout of 90 is refused. The entry
    /// leaves the line parked, with 200 owed and nothing counted; the record stays 900 and the tokens stay in the mediator.
    /// Matters: rules 2 and 4 (2026-12-11).
    function test_native_aRefusalAtPayoutParksTheEntry() public {
        DenyListToken deny = _denyToken(1_000 ether);
        bytes32 id = _release(address(deny), bob, 300 ether);
        assertEq(deny.balanceOf(bob), 100 ether);

        deny.setDenied(bob, true);
        _nextWindow();
        vm.expectEmit(address(mediatorA));
        emit TokenMediator.ReleaseParked(address(deny), bob, 200 ether, id, 0);
        mediatorA.releaseQueued(address(deny), 10);
        assertEq(mediatorA.queueLength(address(deny)), 0, "the line is empty");
        assertEq(mediatorA.queuedTotal(address(deny)), 0, "nothing is queued");
        assertEq(mediatorA.parkedTotal(address(deny)), 200 ether, "the parked entry owes 200");
        _assertParked(address(deny), 0, bob, 200 ether, 200 ether);
        assertEq(mediatorA.mediatorBalance(address(deny)), 900 ether, "the record keeps the parked 200");
        assertEq(deny.balanceOf(address(mediatorA)), 900 ether, "the tokens stay in the mediator");
        _assertBooks(address(deny));
    }

    /// Claim: a refusal of the part paid at once reverts the whole delivery, the queued rest included, and counts nothing.
    /// Shows: bob is denied, a release of 300 reverts with `ReleaseRefused` for the 100 paid now; nothing is queued, the
    /// record is unchanged, and the window allowance is as it was. Matters: rule 1; the message can run again.
    function test_native_aDirectReleaseRefusedInFullRevertsAndCountsNothing() public {
        DenyListToken deny = _denyToken(1_000 ether);
        deny.setDenied(bob, true);
        uint256 allowanceBefore = mediatorA.allowanceRemaining(address(deny));
        (bool ok, bytes memory returned) = ambA.execute(
            address(mediatorA),
            abi.encodeCall(TokenMediator.handleNativeTokens, (address(deny), bob, 300 ether)),
            address(mediatorB),
            bytes32(CHAIN_B),
            _nextId(),
            gasleft()
        );
        assertFalse(ok, "the delivery reverts");
        assertEq(bytes4(returned), TokenMediator.ReleaseRefused.selector, "the revert is a refusal");
        assertEq(mediatorA.queueLength(address(deny)), 0, "nothing queued");
        assertEq(mediatorA.allowanceRemaining(address(deny)), allowanceBefore, "nothing counted");
        assertEq(mediatorA.mediatorBalance(address(deny)), 1_000 ether, "the record is unchanged");
        _assertBooks(address(deny));
    }

    // ---------------------------------------------------------------- refusals and parked entries (2026-12-11)

    /// @dev The books: the balance of the mediator covers its record, and the record covers what the queue and the parked
    /// entries owe.
    function _assertBooks(address token) internal view {
        assertGe(
            IERC20(token).balanceOf(address(mediatorA)),
            mediatorA.mediatorBalance(token),
            "the balance covers the record"
        );
        assertGe(
            mediatorA.mediatorBalance(token),
            mediatorA.queuedTotal(token) + mediatorA.parkedTotal(token),
            "the record covers the queue and the parked entries"
        );
    }

    /// @dev The parked entry at `index`: its recipient, what it owes, and what no window has counted yet.
    function _assertParked(address token, uint256 index, address recipient, uint256 owed, uint256 uncounted)
        internal
        view
    {
        (address got,, uint256 value, uint256 remaining,,) = mediatorA.parkedReleaseAt(token, index);
        assertEq(got, recipient, "the parked recipient");
        assertEq(value, owed, "what the parked entry owes");
        assertEq(remaining, uncounted, "what no window has counted yet");
    }

    /// @dev A release with a call of `token` to `recipient`, delivered on chain A from the message of chain B.
    function _releaseWithCallOf(address token, address recipient, uint256 value, bytes memory data, uint256 callbackGas)
        internal
        returns (bytes32 id)
    {
        id = _nextId();
        (bool ok, bytes memory returned) = ambA.execute(
            address(mediatorA),
            abi.encodeCall(TokenMediator.handleNativeTokensAndCall, (token, recipient, value, data, callbackGas)),
            address(mediatorB),
            bytes32(CHAIN_B),
            id,
            gasleft()
        );
        _bubble(ok, returned);
    }

    /// Claim: a queue payout refused by the token parks its entry, the line goes on, and the later entries are paid in the
    /// same call. Shows: bob (queued first) is refused; the 90 that his entry counted returns to the window; carol's 50
    /// behind him is paid from it. Bob's 200 is parked with nothing counted. Matters: rule 2; a refused head does not hold
    /// the line back.
    function test_native_aRefusedEntryIsParkedAndTheLineGoesOnInTheSameCall() public {
        DenyListToken deny = _denyToken(1_000 ether);
        _release(address(deny), bob, 300 ether);
        _release(address(deny), carol, 50 ether);
        assertEq(mediatorA.queueLength(address(deny)), 2, "bob and carol wait");

        deny.setDenied(bob, true);
        _nextWindow();
        mediatorA.releaseQueued(address(deny), 10);
        assertEq(deny.balanceOf(carol), 50 ether, "carol, behind the refused head, is paid in the same call");
        assertEq(deny.balanceOf(bob), 100 ether, "bob is not paid");
        assertEq(mediatorA.queueLength(address(deny)), 0, "the line is empty");
        assertEq(mediatorA.parkedTotal(address(deny)), 200 ether, "bob's 200 is parked");
        _assertParked(address(deny), 0, bob, 200 ether, 200 ether);
        assertEq(mediatorA.mediatorBalance(address(deny)), 850 ether, "the record falls by what carol got");
        assertEq(mediatorA.allowanceRemaining(address(deny)), 40 ether, "90 returned by bob, 50 paid to carol");
        _assertBooks(address(deny));
    }

    /// Claim: a retry while the token still refuses reverts, and the entry stays parked with its numbers. Shows: the
    /// retry in the same window tries the 90 the window allows, is refused with `ReleaseRefused`, and nothing changes.
    /// Matters: rule 2; a retry never pays a refused recipient and never loses the entry.
    function test_native_aRetryWhileStillRefusedRevertsAndTheEntryStaysParked() public {
        DenyListToken deny = _denyToken(1_000 ether);
        _release(address(deny), bob, 300 ether);
        deny.setDenied(bob, true);
        _nextWindow();
        mediatorA.releaseQueued(address(deny), 10);

        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(TokenMediator.ReleaseRefused.selector, address(deny), bob, 90 ether));
        mediatorA.releaseParked(address(deny), 0);
        _assertParked(address(deny), 0, bob, 200 ether, 200 ether);
        assertEq(mediatorA.parkedTotal(address(deny)), 200 ether, "the parked total is unchanged");
        assertEq(deny.balanceOf(bob), 100 ether, "bob is not paid");
        _assertBooks(address(deny));
    }

    /// Claim: a queue payout that runs out of gas during the token transfer reverts with `ReleaseOutOfGas`, and parks
    /// nothing: the entry keeps its place at the head. Matters: a lack of gas is not a refusal, so an executor cannot
    /// turn starvation into a parked entry.
    function test_native_aPayoutThatRunsOutOfGasRevertsAndParksNothing() public {
        DenyListToken deny = _denyToken(1_000 ether);
        _release(address(deny), bob, 300 ether);
        uint256 bobBefore = deny.balanceOf(bob);
        deny.setBurnsGas(true);
        _nextWindow();
        (bool ok, bytes memory returned) =
            address(mediatorA).call{gas: 200_000}(abi.encodeCall(TokenMediator.releaseQueued, (address(deny), 10)));
        assertFalse(ok, "too little gas reverts");
        assertEq(bytes4(returned), TokenMediator.ReleaseOutOfGas.selector);
        assertEq(mediatorA.queueLength(address(deny)), 1, "the entry waits at the head");
        assertEq(mediatorA.parkedTotal(address(deny)), 0, "nothing is parked");
        assertEq(deny.balanceOf(bob), bobBefore, "bob is not paid");
        _assertBooks(address(deny));
    }

    /// Claim: a parked entry still counts against the balance, so a new release may take only what the record holds less
    /// what the queue and the parked entries owe. Shows: after bob's 200 is parked, one wei more than the rest is refused
    /// with `InsufficientMediatorBalance`. Matters: the parked value cannot be paid twice.
    function test_native_aNewReleaseCannotTakeWhatAParkedEntryOwes() public {
        DenyListToken deny = _denyToken(1_000 ether);
        _release(address(deny), bob, 300 ether);
        deny.setDenied(bob, true);
        _nextWindow();
        mediatorA.releaseQueued(address(deny), 10);
        _assertParked(address(deny), 0, bob, 200 ether, 200 ether);
        uint256 rest = mediatorA.mediatorBalance(address(deny)) - mediatorA.queuedTotal(address(deny))
            - mediatorA.parkedTotal(address(deny));
        (bool ok, bytes memory returned) = _releaseReturning(address(deny), carol, rest + 1);
        assertFalse(ok, "one wei above the rest is refused");
        assertEq(bytes4(returned), TokenMediator.InsufficientMediatorBalance.selector);
        _assertBooks(address(deny));
    }

    /// Claim: a parked entry that completes after the head has moved past it leaves the head where it is. Shows: carol's
    /// entry behind bob's parked one is paid in the same call and the head moves past her; bob's retries then complete,
    /// and the queue is empty with the head still at 2. Matters: the head never moves back to an entry that is paid.
    function test_native_aCompletedParkedEntryLeavesTheHeadWhereItIs() public {
        DenyListToken deny = _denyToken(1_000 ether);
        _release(address(deny), bob, 300 ether);
        _release(address(deny), carol, 50 ether);
        deny.setDenied(bob, true);
        _nextWindow();
        mediatorA.releaseQueued(address(deny), 10);
        assertEq(mediatorA.queueHead(address(deny)), 2, "carol was paid behind the parked bob");
        deny.setDenied(bob, false);
        for (uint256 window = 0; window < 20 && mediatorA.parkedTotal(address(deny)) != 0; window++) {
            _nextWindow();
            mediatorA.releaseParked(address(deny), 0);
        }
        assertEq(mediatorA.parkedTotal(address(deny)), 0, "bob's entry completed");
        assertEq(deny.balanceOf(bob), 300 ether, "bob is paid all of his 300");
        assertEq(mediatorA.queueHead(address(deny)), 2, "the head stays past both entries");
        assertEq(mediatorA.queueLength(address(deny)), 0, "the queue is empty");
        _assertBooks(address(deny));
    }

    /// @dev A native release that returns what the mediator answered, so a test can read the revert of a refusal.
    function _releaseReturning(address token, address recipient, uint256 value)
        internal
        returns (bool ok, bytes memory returned)
    {
        (ok, returned) = ambA.execute(
            address(mediatorA),
            abi.encodeCall(TokenMediator.handleNativeTokens, (token, recipient, value)),
            address(mediatorB),
            bytes32(CHAIN_B),
            _nextId(),
            gasleft()
        );
    }

    /// Claim: the call that parks a refused entry is measured against the reserve that a token transfer keeps back
    /// (`TRANSFER_GAS_RESERVE`). Shows: the whole call is logged with the reserve, and the entry is parked. The reserve
    /// covers only the writes after the refusal, so the whole call (the release, the token's revert and the writes) can
    /// use more than the reserve. Matters: the doc's figure for the park writes, which the log reports, not a bound it proves.
    function test_gas_aParkingCallIsMeasuredAgainstTheTransferReserve() public {
        DenyListToken deny = _denyToken(1_000 ether);
        _release(address(deny), bob, 300 ether);
        deny.setDenied(bob, true);
        _nextWindow();
        mediatorA.releaseQueued(address(deny), 10);
        emit log_named_uint("park call gas used", vm.lastCallGas().gasTotalUsed);
        emit log_named_uint("transfer reserve", mediatorA.TRANSFER_GAS_RESERVE());
        _assertParked(address(deny), 0, bob, 200 ether, 200 ether);
    }

    /// Claim: a retry of a parked entry that runs out of gas during the token transfer reverts with `ReleaseOutOfGas`,
    /// and the entry stays parked with its counts unchanged. Matters: the same as above, for `releaseParked`.
    function test_native_aRetryThatRunsOutOfGasRevertsAndTheEntryStaysParked() public {
        DenyListToken deny = _denyToken(1_000 ether);
        _release(address(deny), bob, 300 ether);
        deny.setDenied(bob, true);
        _nextWindow();
        mediatorA.releaseQueued(address(deny), 10);
        deny.setDenied(bob, false);
        deny.setBurnsGas(true);
        (bool ok, bytes memory returned) =
            address(mediatorA).call{gas: 200_000}(abi.encodeCall(TokenMediator.releaseParked, (address(deny), 0)));
        assertFalse(ok, "too little gas reverts");
        assertEq(bytes4(returned), TokenMediator.ReleaseOutOfGas.selector);
        _assertParked(address(deny), 0, bob, 200 ether, 200 ether);
        assertEq(mediatorA.parkedTotal(address(deny)), 200 ether, "the parked total is unchanged");
        assertEq(deny.balanceOf(bob), 100 ether, "bob is not paid");
        _assertBooks(address(deny));
    }

    /// Claim: after the freeze lifts, a retry pays the recipient only, and no more than the window allows; the rest waits
    /// for later windows, each of which counts its own allowance. Shows: 90, then 81, then the last 29 (the record falls
    /// by each payment). Matters: rule 3; a parked amount never leaves ahead of the window that pays it.
    function test_native_aRetryAfterUnfreezePaysTheRecipientOnlyWithinTheBound() public {
        DenyListToken deny = _denyToken(1_000 ether);
        bytes32 id = _release(address(deny), bob, 300 ether);
        assertTrue(id != bytes32(0));
        deny.setDenied(bob, true);
        _nextWindow();
        mediatorA.releaseQueued(address(deny), 10);
        deny.setDenied(bob, false);

        vm.prank(carol);
        mediatorA.releaseParked(address(deny), 0);
        assertEq(deny.balanceOf(bob), 190 ether, "bob gets the window's 90 on the retry");
        assertEq(deny.balanceOf(carol), 0, "nobody but the recipient is paid");
        _assertParked(address(deny), 0, bob, 110 ether, 110 ether);
        assertEq(mediatorA.allowanceRemaining(address(deny)), 0, "the window is used up");
        _assertBooks(address(deny));

        _nextWindow();
        vm.prank(carol);
        mediatorA.releaseParked(address(deny), 0);
        assertEq(deny.balanceOf(bob), 271 ether, "81, which is 10% of the 810 left in the record");
        _assertParked(address(deny), 0, bob, 29 ether, 29 ether);

        _nextWindow();
        mediatorA.releaseParked(address(deny), 0);
        assertEq(deny.balanceOf(bob), 300 ether, "the last 29");
        assertEq(mediatorA.parkedTotal(address(deny)), 0, "nothing stays parked");
        (address gone,,,,,) = mediatorA.parkedReleaseAt(address(deny), 0);
        assertEq(gone, address(0), "the entry left the parked set");
        assertEq(mediatorA.mediatorBalance(address(deny)), 700 ether, "the record falls by what was paid");
        _assertBooks(address(deny));
    }

    /// Claim: a parked entry with a call is paid whole, and calls back once, after the freeze lifts. Shows: the call entry
    /// is refused once it is complete and parked with nothing uncounted; the retry moves the whole 300 and calls
    /// `onTokenBridged` with the amount that arrived. Matters: rule 2, the call case, with the gas rules of the callback.
    function test_withCall_aParkedEntryWithACallIsPaidWholeOnRetryAndCallsBack() public {
        DenyListToken deny = _denyToken(1_000 ether);
        RecordingReceiver receiver = new RecordingReceiver();
        bytes memory data = hex"c0de";
        _nextWindow();
        _releaseWithCallOf(address(deny), address(receiver), 300 ether, data, TEST_CALLBACK_GAS);
        _nextWindow();
        mediatorA.releaseQueued(address(deny), 10);
        assertEq(mediatorA.queueLength(address(deny)), 1, "the call entry waits until its whole value is counted");

        deny.setDenied(address(receiver), true);
        _nextWindow();
        mediatorA.releaseQueued(address(deny), 10);
        _assertParked(address(deny), 0, address(receiver), 300 ether, 0);
        assertEq(mediatorA.parkedTotal(address(deny)), 300 ether, "parked whole");

        deny.setDenied(address(receiver), false);
        vm.expectCall(
            address(receiver),
            abi.encodeWithSignature("onTokenBridged(address,uint256,bytes)", address(deny), 300 ether, data)
        );
        mediatorA.releaseParked(address(deny), 0);
        assertEq(deny.balanceOf(address(receiver)), 300 ether, "the receiver is paid the whole value");
        assertEq(mediatorA.parkedTotal(address(deny)), 0, "nothing stays parked");
        assertEq(mediatorA.mediatorBalance(address(deny)), 700 ether, "the record falls by 300");
        _assertBooks(address(deny));
    }

    /// Claim: no order of windows, payouts, retries, freezes and competing releases lets the recipients receive more in a
    /// window than that window's allowance, and the books hold after every step. Shows: three recipients (two accounts and
    /// a contract that takes a call) hold a queue of plain and call entries; each window, the freeze of each recipient is
    /// toggled at random, a competing release may come in, the queue is paid, and each of the first three slots is
    /// retried. The two accounts together receive at most the allowance that the window showed before its first action.
    /// A call entry counts its allowance in the windows before it and moves its whole value when complete, so the contract
    /// is checked against its total value instead. Matters: rule 3 (no bypass of the bound through a parked entry).
    function testFuzz_native_aParkedValueNeverPaysAboveTheBound(uint256 seed, uint256 firstValue) public {
        firstValue = bound(firstValue, 101 ether, 400 ether);
        DenyListToken deny = _denyToken(1_000 ether);
        address token = address(deny);
        RecordingReceiver contractRecipient = new RecordingReceiver();
        _release(token, bob, firstValue);
        _release(token, carol, firstValue / 2);
        _releaseWithCallOf(token, address(contractRecipient), firstValue / 3, "", TEST_CALLBACK_GAS);
        address[3] memory recipients = [bob, carol, address(contractRecipient)];
        for (uint256 i = 0; i < 30; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            for (uint256 j = 0; j < recipients.length; j++) {
                deny.setDenied(recipients[j], (seed >> (8 * j)) % 2 == 0);
            }
            _nextWindow();
            uint256 allowance = mediatorA.allowanceRemaining(token);
            uint256 receivedBefore = _plainReceived(token);
            if (seed % 3 == 0) _releaseReturning(token, alice, bound(seed >> 16, 1, 200 ether));
            mediatorA.releaseQueued(token, 10);
            for (uint256 slot = 0; slot < 3; slot++) {
                try mediatorA.releaseParked(token, slot) {} catch {}
            }
            assertLe(_plainReceived(token) - receivedBefore, allowance, "a window paid more than its allowance");
            assertLe(IERC20(token).balanceOf(address(contractRecipient)), firstValue / 3, "the call entry overpaid");
            _assertBooks(token);
        }
    }

    /// @dev What bob and carol hold of `token`, together: the two accounts whose entries are plain.
    function _plainReceived(address token) private view returns (uint256) {
        return IERC20(token).balanceOf(bob) + IERC20(token).balanceOf(carol);
    }

    // ---------------------------------------------------------------- bridged copies

    /// Claim: a copy with no supply mints the whole of the release that opens the window; later mints of that window
    /// and of later windows are bounded by the supply once it is 7 full windows old. Shows: the first mint of 1,000 is
    /// whole; 500 more in the same window queues whole; the next 7 windows mint nothing (the supply is younger than 7
    /// windows), the 8th 100 (10% of 1,000), the next three 100 each (the 100s minted since are young, 10% of the
    /// matured 1,000), and the 12th the last 100 of the queue. Matters: rule 3, and its residual (a forged first mint
    /// is not bounded).
    function test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt() public {
        _mint(_token(), bob, 1_000 ether);
        address copy = mediatorB.bridgedTokenAddress(_token());
        assertEq(MockERC20(copy).balanceOf(bob), 1_000 ether);
        _mint(_token(), carol, 500 ether);
        assertEq(MockERC20(copy).balanceOf(carol), 0);
        assertEq(mediatorB.queuedTotal(copy), 500 ether);
        for (uint256 w = 1; w <= MATURITY_WINDOWS; w++) {
            _nextWindow();
            assertEq(mediatorB.allowanceRemaining(copy), 0, "the supply is younger than 7 windows");
            mediatorB.releaseQueued(copy, 10);
            assertEq(MockERC20(copy).balanceOf(carol), 0);
        }
        _nextWindow();
        assertEq(mediatorB.allowanceRemaining(copy), 100 ether);
        mediatorB.releaseQueued(copy, 10);
        assertEq(MockERC20(copy).balanceOf(carol), 100 ether);
        for (uint256 w = 2; w <= 4; w++) {
            _nextWindow();
            mediatorB.releaseQueued(copy, 10);
            assertEq(MockERC20(copy).balanceOf(carol), w * 100 ether, "the 100s minted since are still young");
        }
        _nextWindow();
        mediatorB.releaseQueued(copy, 10);
        assertEq(MockERC20(copy).balanceOf(carol), 500 ether, "the queue is paid");
    }

    /// Claim: the allowance view of a copy with no supply is the largest number, since its window opens with the value
    /// of the release that opens it. Matters: the dapp can tell that a first mint will not queue.
    function test_copy_theViewOfAZeroSupplyCopyIsUnbounded() public {
        _mint(_token(), bob, 1 ether);
        address copy = mediatorB.bridgedTokenAddress(_token());
        vm.startPrank(bob);
        MockERC20(copy).approve(address(mediatorB), 1 ether);
        mediatorB.relayTokens(copy, bob, 1 ether);
        vm.stopPrank();
        _nextWindow();
        assertEq(mediatorB.allowanceRemaining(copy), type(uint256).max);
    }

    // ---------------------------------------------------------------- releases with a call

    /// Claim: a queued release with a call moves nothing until the whole entry is counted, then moves the whole value
    /// once and calls back once. Shows: 300 with a call to a receiver, on a record of 1,000: 100 is counted at once
    /// and 100 in the next window with nothing moved (the record still holds all 1,000); the third window moves 300
    /// and the callback runs once with 300. Matters: amended rule 6; a contract that expects a callback never holds
    /// part of a release with no callback.
    function test_withCall_aQueuedReleaseMovesWholeOnceCompleteAndCallsBackOnce() public {
        RecordingReceiver receiver = new RecordingReceiver();
        _lock(1_000 ether);
        bytes32 id = _releaseWithCall(address(receiver), 300 ether, "hello", TEST_CALLBACK_GAS);
        assertEq(tokenA.balanceOf(address(receiver)), 0, "nothing moves at once");
        assertEq(receiver.calls(), 0);
        assertEq(mediatorA.queuedTotal(_token()), 300 ether, "the queue owes the whole value");
        assertEq(mediatorA.mediatorBalance(_token()), 1_000 ether);
        assertEq(mediatorA.allowanceRemaining(_token()), 0, "the window counted 100 against the entry");
        (,,, uint256 remaining,,) = mediatorA.queuedReleaseAt(_token(), 0);
        assertEq(remaining, 200 ether);

        _nextWindow();
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(address(receiver)), 0, "still nothing after 200 counted");
        assertEq(receiver.calls(), 0);

        _nextWindow();
        vm.expectEmit(address(mediatorA));
        emit TokenMediator.TokensBridged(_token(), address(receiver), 300 ether, id);
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(address(receiver)), 300 ether);
        assertEq(receiver.calls(), 1);
        assertEq(receiver.lastValue(), 300 ether);
        assertEq(receiver.lastData(), bytes("hello"));
        assertEq(mediatorA.queuedTotal(_token()), 0);
        assertEq(mediatorA.mediatorBalance(_token()), 700 ether);
    }

    /// Claim: the callback of a queued release gets exactly the stated gas in the payer's transaction: a payer with
    /// too little gas reverts the payout, and nothing changes. Shows: `releaseQueued` with 200,000 gas reverts with
    /// `InsufficientGas` for a callback of 1,000,000 and leaves the entry; with enough gas it pays and calls back.
    /// Matters: rule 6.
    function test_withCall_aPayerWithTooLittleGasRevertsThePayout() public {
        RecordingReceiver receiver = new RecordingReceiver();
        _lock(1_000 ether);
        _releaseWithCall(address(receiver), 150 ether, "", TEST_CALLBACK_GAS);
        _nextWindow();
        (bool ok, bytes memory returned) =
            address(mediatorA).call{gas: 200_000}(abi.encodeCall(TokenMediator.releaseQueued, (_token(), 10)));
        assertFalse(ok, "too little gas reverts");
        assertEq(bytes4(returned), ExactGasCall.InsufficientGas.selector);
        assertEq(mediatorA.queueLength(_token()), 1, "the entry waits");
        assertEq(tokenA.balanceOf(address(receiver)), 0);

        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(address(receiver)), 150 ether);
        assertEq(receiver.calls(), 1);
    }

    /// Claim: a callback that fails with its gas after a queued payout is recorded as today: the tokens stay with the
    /// receiver and `CallbackFailed` is emitted. Matters: rule 6, "handled as it is today".
    function test_withCall_aFailingCallbackAfterAQueuedPayoutIsRecorded() public {
        RecordingReceiver receiver = new RecordingReceiver();
        receiver.setRefuse(true);
        _lock(1_000 ether);
        bytes32 id = _releaseWithCall(address(receiver), 150 ether, "", TEST_CALLBACK_GAS);
        _nextWindow();
        vm.expectEmit(address(mediatorA));
        emit TokenMediator.CallbackFailed(_token(), address(receiver), id);
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(address(receiver)), 150 ether);
    }

    /// Claim: a queued delivery through the delivery router leaves nothing in the router before it is complete, so
    /// `sweep` cannot take part of it, and once complete the recipient gets the whole value with no tip. Shows: the
    /// router holds 0 and `sweep` reverts with `NothingToSweep` after one payout window; the last payout pays the
    /// recipient 300 and the reward address nothing, though the terms ask a fixed tip of 5. Matters: the amendment of
    /// rules 4 and 6 (the router holds nothing between deliveries), and the residual of rule 9 (no tip for a queued
    /// delivery).
    function test_withCall_aQueuedDeliveryThroughTheRouterLeavesNothingToSweep() public {
        DeliveryRouter router = new DeliveryRouter(
            ITokenMediator(address(mediatorA)),
            IWETH(address(new MockWrappedNative())),
            makeAddr("reward"),
            makeAddr("failed delivery")
        );
        _lock(1_000 ether);
        bytes memory terms = abi.encode(DeliveryRouter.FeeDirector(dave, 1, 5 ether, 0, 0));
        _releaseWithCall(address(router), 300 ether, terms, TEST_CALLBACK_GAS);
        _nextWindow();
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(address(router)), 0, "the router holds nothing");
        vm.expectRevert(abi.encodeWithSelector(DeliveryRouter.NothingToSweep.selector, _token()));
        router.sweep(_token());
        _nextWindow();
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(dave), 300 ether, "the whole value, no tip outside executeMessage");
        assertEq(tokenA.balanceOf(makeAddr("reward")), 0);
        assertEq(tokenA.balanceOf(address(router)), 0);
    }

    // ---------------------------------------------------------------- the shared guard

    /// Claim: a callback of a queued payout that executes another message on the bridge cannot nest a release: the
    /// handler refuses with `ReleaseInProgress`, the callback fails (`CallbackFailed`), and the message stays
    /// undelivered and can be delivered later. Matters: one guard for `releaseQueued` and the handlers.
    function test_guard_aCallbackThatExecutesAMessageGetsCallbackFailedAndTheMessageStaysDeliverable() public {
        NestingReceiver receiver = new NestingReceiver();
        _lock(1_000 ether);
        bytes32 id = _releaseWithCall(address(receiver), 150 ether, "", TEST_CALLBACK_GAS);

        // A pending honest message of mediator B: unlock 10 to carol on chain A.
        vm.prank(address(mediatorB));
        ambB.requireToPassMessage(
            address(mediatorA), abi.encodeCall(TokenMediator.handleNativeTokens, (_token(), carol, 10 ether)), 0
        );
        uint256 pending = _lastIndexB();
        receiver.arm(ambA, ambB, pending);

        _nextWindow();
        vm.expectEmit(address(mediatorA));
        emit TokenMediator.CallbackFailed(_token(), address(receiver), id);
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(address(receiver)), 150 ether, "the queued release is paid");
        assertEq(tokenA.balanceOf(carol), 0, "the nested message did not run");

        (bool ok,) = _deliverBtoA(pending);
        assertTrue(ok, "the message is delivered later");
        assertEq(tokenA.balanceOf(carol), 10 ether);
    }

    /// Claim: the callback of a release cannot pay a queue. Shows: a queue of a deny-list token waits; a release of
    /// token A with a call to a receiver that calls `releaseQueued` for that queue records `CallbackFailed`, and the
    /// queue is unchanged. Matters: the same guard, the other way.
    function test_guard_aHandlerCallbackCannotPayTheQueue() public {
        DenyListToken deny = _denyToken(1_000 ether);
        _release(address(deny), bob, 300 ether);
        _nextWindow();
        QueuePayingReceiver receiver = new QueuePayingReceiver();
        receiver.setQueueToken(address(deny));
        _lock(1_000 ether);
        bytes32 id = _nextIdPeek();
        vm.expectEmit(address(mediatorA));
        emit TokenMediator.CallbackFailed(_token(), address(receiver), id);
        _releaseWithCall(address(receiver), 1 ether, "", TEST_CALLBACK_GAS);
        assertEq(deny.balanceOf(bob), 100 ether, "the queue was not paid");
        assertEq(mediatorA.queuedTotal(address(deny)), 200 ether);
    }

    /// Claim: `releaseQueued` is refused while the mediator pulls tokens from a sender. Shows: a token whose
    /// `transferFrom` calls `releaseQueued` gets `HandlerDuringTransfer`. Matters: the pull measures a balance
    /// difference, which a payout during the pull would falsify.
    function test_guard_releaseQueuedIsRefusedDuringAPull() public {
        HookToken hook = new HookToken();
        hook.mint(alice, 10 ether);
        vm.prank(alice);
        hook.approve(address(mediatorA), type(uint256).max);
        hook.arm(address(mediatorA), abi.encodeCall(TokenMediator.releaseQueued, (address(hook), 1)));
        vm.prank(alice);
        mediatorA.relayTokens(address(hook), alice, 10 ether);
        assertFalse(hook.hookOk());
        assertEq(bytes4(hook.hookReturned()), TokenMediator.HandlerDuringTransfer.selector);
    }

    // ---------------------------------------------------------------- views

    /// Claim: the views name each entry of the queue. Shows: `queueHead`, `queueLength` and `queuedReleaseAt` after
    /// two queued releases and one payout. Matters: the dapp and the explorer can show queued releases (owner question 2).
    function test_views_nameEachEntry() public {
        _lock(1_000 ether);
        bytes32 first = _release(_token(), bob, 150 ether);
        bytes32 second = _releaseWithCall(carol, 20 ether, "", TEST_CALLBACK_GAS);
        assertEq(mediatorA.queueHead(_token()), 0);
        assertEq(mediatorA.queueLength(_token()), 2);
        (address recipient, bool withCall, uint256 value, uint256 remaining, bytes32 messageId, uint256 callbackGas) =
            mediatorA.queuedReleaseAt(_token(), 1);
        assertEq(recipient, carol);
        assertTrue(withCall);
        assertEq(value, 20 ether);
        assertEq(remaining, 20 ether);
        assertEq(messageId, second);
        assertEq(callbackGas, TEST_CALLBACK_GAS);
        (recipient,, value, remaining, messageId,) = mediatorA.queuedReleaseAt(_token(), 0);
        assertEq(recipient, bob);
        assertEq(value, 50 ether);
        assertEq(messageId, first);
        _nextWindow();
        mediatorA.releaseQueued(_token(), 10);
        assertEq(mediatorA.queueHead(_token()), 2);
        assertEq(mediatorA.queueLength(_token()), 0);
        assertEq(tokenA.balanceOf(carol), 20 ether);
    }

    // ---------------------------------------------------------------- review of 2026-12-04 (HB-08)

    /// Claim: an entry with a call at the head of a copy's queue counts toward the base as if minted, so the allowance
    /// compounds while it waits, as it does for a plain entry. Shows: a matured copy supply of 1 at 10% per window; a
    /// delivery of 1,000 with a call to a receiver, and carol's plain 1 behind it. The head completes and carol is paid
    /// within 112 windows (with the maturity of 7 full windows the base grows by r per window, where
    /// r^8 = r^7 + 0.1, about 1.0645, and ln(1,001) / ln(r) is about 110.5; it was 78.8 with the one-window lag).
    /// Before the fix the supply never grew while the head waited, so each window counted 0.1 against it and after 100
    /// windows carol had nothing. Matters: every `DeliveryRouter` delivery is an entry with a call.
    function test_review_aCopyEntryWithACallCompoundsLikeAPlainOne() public {
        _mint(_token(), bob, 1 ether);
        address copy = mediatorB.bridgedTokenAddress(_token());
        _mature();
        RecordingReceiver receiver = new RecordingReceiver();
        _mintWithCall(_token(), address(receiver), 1_000 ether);
        _mint(_token(), carol, 1 ether);
        assertEq(MockERC20(copy).balanceOf(carol), 0, "carol waits behind the head");
        uint256 windows;
        while (MockERC20(copy).balanceOf(carol) < 1 ether && windows < 160) {
            _nextWindow();
            windows++;
            mediatorB.releaseQueued(copy, 10);
        }
        emit log_named_uint("windows until carol is paid", windows);
        assertEq(MockERC20(copy).balanceOf(carol), 1 ether, "carol is paid");
        assertLe(windows, 112, "within about ln(1,001) / ln(1.0645) windows");
        assertEq(MockERC20(copy).balanceOf(address(receiver)), 1_000 ether, "the head moved whole");
        assertEq(receiver.calls(), 1, "and called back once");
    }

    /// Claim: a deposit made right before a forged release does not raise the allowance that the release opens. Shows:
    /// a matured pool of 1,000; mallory locks 9,000 of her own, then a forged release of 1,000 to her opens the
    /// window: it is paid 100 (10% of the old pool) and 900 queues. Before the fix the snapshot counted her 9,000 and
    /// paid the whole 1,000 (X = P(1 - s) / s empties a pool P in one window). Matters: the bound must not grow with
    /// capital that the attacker brings in the same window.
    function test_review_aDepositRightBeforeAForgeryDoesNotRaiseItsAllowance() public {
        _lock(1_000 ether);
        address mallory = makeAddr("mallory");
        tokenA.mint(mallory, 9_000 ether);
        vm.startPrank(mallory);
        tokenA.approve(address(mediatorA), type(uint256).max);
        mediatorA.relayTokens(address(tokenA), mallory, 9_000 ether);
        vm.stopPrank();
        _release(_token(), mallory, 1_000 ether);
        assertEq(tokenA.balanceOf(mallory), 100 ether, "the forged take is 10% of the old pool");
        assertEq(mediatorA.queuedTotal(_token()), 900 ether, "the rest queues");
    }

    /// Claim: a deposit counts only once it is 7 full windows old, so locking at the end of one window does not raise
    /// the allowance of the next. Shows: mallory locks 9,000 in the last second of a window L; a forged release of
    /// 1,000 in the first second of the next is paid 100. In window L + 8 her deposit counts. Matters: the lag is at
    /// least 7 full windows, whenever the deposit falls in its window.
    function test_review_aDepositAtTheEndOfAWindowDoesNotRaiseTheNext() public {
        _lock(1_000 ether);
        vm.warp((block.timestamp / WINDOW + 1) * WINDOW - 1);
        uint256 lockWindow = block.timestamp / WINDOW;
        _lockFrom(makeAddr("mallory"), 9_000 ether);
        _nextWindow();
        assertEq(mediatorA.allowanceRemaining(_token()), 100 ether, "the deposit is not yet a window old");
        _release(_token(), makeAddr("mallory"), 1_000 ether);
        assertEq(tokenA.balanceOf(makeAddr("mallory")), 100 ether);
        vm.warp((lockWindow + MATURITY_WINDOWS + 1) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 990 ether, "10% of 9,900 once it matured");
    }

    /// Claim: a copy's mints count toward its base only once they are a full window old. Shows: a matured copy supply
    /// of 1,000; in one window mallory's honest mint of 100 is paid (supply 1,100); a forged mint of 1,000 that opens
    /// the next window is paid 100 (10% of the matured 1,000), not 110, and the rest queues. Matters: bridging in
    /// honestly right before a forged mint does not inflate its allowance.
    function test_review_aMintRightBeforeAForgedMintDoesNotRaiseItsAllowance() public {
        _mint(_token(), bob, 1_000 ether);
        address copy = mediatorB.bridgedTokenAddress(_token());
        _mature();
        address mallory = makeAddr("mallory");
        _mint(_token(), mallory, 100 ether);
        assertEq(MockERC20(copy).totalSupply(), 1_100 ether);
        _nextWindow();
        _mint(_token(), mallory, 1_000 ether);
        assertEq(MockERC20(copy).balanceOf(mallory), 200 ether, "100 honest, then 10% of the matured 1,000");
        assertEq(mediatorB.queuedTotal(copy), 900 ether);
    }

    /// Claim: a fresh native token still starts: a release waits until the deposits behind it are 7 full windows old,
    /// then the bound applies to them. Shows: 1,000 locked and a release of 100 in the same window queues whole; the
    /// next window pays nothing; the 8th window after pays it. Matters: the lag delays a fresh token, it never freezes
    /// it.
    function test_review_aFreshNativeTokenStartsOnceItsDepositsMature() public {
        _lockNow(1_000 ether);
        _release(_token(), bob, 100 ether);
        assertEq(tokenA.balanceOf(bob), 0, "nothing is a window old yet");
        _nextWindow();
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(bob), 0, "still younger than 7 full windows");
        vm.warp(block.timestamp + MATURITY_WINDOWS * WINDOW);
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(bob), 100 ether, "10% of the matured 1,000");
    }

    /// Claim: a fresh copy still starts: its first mint is whole (no supply, nothing counted), a later mint waits until
    /// that supply is 7 full windows old, and a supply that exists but is all younger than that allows nothing (it
    /// does not reopen the zero-supply rule). Shows: 1,000 minted whole; 100 in the next window queues; 8 windows after
    /// the first mint it is paid. Matters: "base 0" lets through only the opening release of a copy that holds nothing.
    function test_review_aFreshCopyStartsAndAYoungSupplyDoesNotReopenTheZeroRule() public {
        _mint(_token(), bob, 1_000 ether);
        address copy = mediatorB.bridgedTokenAddress(_token());
        _nextWindow();
        assertEq(mediatorB.allowanceRemaining(copy), 0, "a young supply allows nothing");
        _mint(_token(), carol, 100 ether);
        assertEq(MockERC20(copy).balanceOf(carol), 0);
        vm.warp(block.timestamp + MATURITY_WINDOWS * WINDOW);
        mediatorB.releaseQueued(copy, 10);
        assertEq(MockERC20(copy).balanceOf(carol), 100 ether);
    }

    // ---------------------------------------------------------------- decision 2026-12-04, item 2: K = 7 windows

    /// @dev `SHARE_BPS` of `base`, rounded up, as the mediator computes an allowance.
    function _share(uint256 base) internal pure returns (uint256) {
        return (base * SHARE_BPS + 9_999) / 10_000;
    }

    /// Claim: capital locked one window before a forged release does not raise any allowance for the next 7 windows;
    /// each of those windows pays the forgery at most the share of the honest pool that is left, and only in the 8th
    /// window after the lock does the capital count. Shows: a matured honest pool of 1,000; mallory locks
    /// 9,000 (X = P(1 - s) / s, the HB-08 drain) in window L; a forged release of 1,000 to her opens window L + 1 and
    /// the queue is paid every window: windows L + 1 to L + 7 pay exactly 10% of what is left of the honest pool each
    /// (100, 90, 81, ...), 521.7 in all, about half the pool, never the whole of it; window L + 8 sees the 9,000.
    /// Before the change the second window counted her 9,000 and paid the rest of the release at once. Matters:
    /// decision item 2, "capital an attacker locks must sit in the pool, visible, for a week before it raises any
    /// allowance".
    function test_minBase_capitalLockedAWindowAheadRaisesNoAllowanceForSevenWindows() public {
        _lock(1_000 ether);
        address mallory = makeAddr("mallory");
        _lockFrom(mallory, 9_000 ether);
        _nextWindow();
        _release(_token(), mallory, 1_000 ether);
        uint256 honest = 1_000 ether;
        uint256 taken = _share(honest);
        assertEq(tokenA.balanceOf(mallory), taken, "window L + 1: 10% of the honest pool");
        for (uint256 w = 2; w <= 7; w++) {
            _nextWindow();
            uint256 expected = _share(honest - taken);
            assertEq(mediatorA.allowanceRemaining(_token()), expected, "the capital is still younger than 7 windows");
            mediatorA.releaseQueued(_token(), 10);
            taken += expected;
            assertEq(tokenA.balanceOf(mallory), taken, "each window pays 10% of the honest pool left");
        }
        assertEq(taken, 521.7031 ether, "1,000 x (1 - 0.9^7)");
        assertLt(taken, honest, "the pool is not drained in the 7 windows after the lock");
        _nextWindow();
        assertEq(
            mediatorA.allowanceRemaining(_token()),
            _share(10_000 ether - taken),
            "window L + 8: the capital is 7 full windows old and counts"
        );
    }

    /// Claim: the boundary is 7 full windows, wherever the deposit falls in its window. Shows: a deposit of 9,000 in
    /// the last second of window L does not count in the first second of window L + 7 and counts in the first second of
    /// L + 8 (7 windows and one second later); a deposit in the first second of a window L' counts from L' + 8 (8
    /// windows later), not in the last second of L' + 7. Matters: "a new deposit counts toward the base after 7 to 8
    /// days".
    function test_minBase_aDepositCountsFromTheEighthWindowAfterIt() public {
        _lock(1_000 ether);
        vm.warp((block.timestamp / WINDOW + 1) * WINDOW - 1);
        uint256 lockWindow = block.timestamp / WINDOW;
        _lockFrom(makeAddr("mallory"), 9_000 ether);
        vm.warp((lockWindow + 7) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 100 ether, "window L + 7: not yet");
        vm.warp((lockWindow + 8) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 1_000 ether, "window L + 8: 10% of 10,000");

        uint256 second = block.timestamp / WINDOW;
        _lockFrom(makeAddr("mallory"), 10_000 ether);
        vm.warp((second + 8) * WINDOW - 1);
        assertEq(mediatorA.allowanceRemaining(_token()), 1_000 ether, "the last second of L' + 7: not yet");
        vm.warp((second + 8) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 2_000 ether, "the first second of L' + 8: it counts");
    }

    /// Claim: a fresh native token pays nothing until its first deposits are 7 full windows old, then the bound
    /// applies. Shows: 1,000 locked and a release of 100 in the same window queues whole; windows 1 to 7 after pay
    /// nothing; window 8 pays it. Matters: decision item 2, "a fresh token simply waits 7 windows"; it is never frozen.
    function test_minBase_aFreshNativeTokenWaitsSevenWindows() public {
        _lockNow(1_000 ether);
        _release(_token(), bob, 100 ether);
        for (uint256 w = 1; w <= 7; w++) {
            _nextWindow();
            mediatorA.releaseQueued(_token(), 10);
            assertEq(tokenA.balanceOf(bob), 0, "younger than 7 full windows");
        }
        _nextWindow();
        mediatorA.releaseQueued(_token(), 10);
        assertEq(tokenA.balanceOf(bob), 100 ether, "10% of the matured 1,000");
    }

    /// Claim: a fresh copy mints its first release whole (it holds nothing), then mints nothing until that supply is 7
    /// full windows old; a young supply never reopens the zero rule. Shows: 1,000 minted whole; 100 in the next window
    /// queues; windows 2 to 7 mint nothing; window 8 mints the 100. Matters: rule 3 and the 2026-12-04 zero rule, with
    /// K = 7.
    function test_minBase_aFreshCopyMintsItsFirstReleaseThenWaitsSevenWindows() public {
        _mint(_token(), bob, 1_000 ether);
        address copy = mediatorB.bridgedTokenAddress(_token());
        assertEq(MockERC20(copy).balanceOf(bob), 1_000 ether);
        _nextWindow();
        _mint(_token(), carol, 100 ether);
        for (uint256 w = 2; w <= 7; w++) {
            _nextWindow();
            assertEq(mediatorB.allowanceRemaining(copy), 0, "a young supply allows nothing");
            mediatorB.releaseQueued(copy, 10);
            assertEq(MockERC20(copy).balanceOf(carol), 0);
        }
        _nextWindow();
        mediatorB.releaseQueued(copy, 10);
        assertEq(MockERC20(copy).balanceOf(carol), 100 ether, "10% of the matured 1,000");
    }

    /// Claim: outflows lower the base at once, and an inflow that puts the same amount back does not raise it again
    /// for 7 windows, so the base is never above the smallest it was in that time. Shows: a matured pool of 1,000;
    /// a release of 100 (paid) makes the next window's allowance 90; 100 locked back leaves it at 90 for the windows up
    /// to L + 7 and the lock counts in L + 8 (allowance 100 again). Matters: "the min must never exceed the current
    /// matured base"; before the change the base returned to 1,000 two windows after the lock.
    function test_minBase_anOutflowLowersTheBaseAtOnceAndARefillWaitsSevenWindows() public {
        _lock(1_000 ether);
        _release(_token(), bob, 100 ether);
        _nextWindow();
        assertEq(mediatorA.allowanceRemaining(_token()), 90 ether, "the release lowered the base at once");
        uint256 lockWindow = block.timestamp / WINDOW;
        _lockNow(100 ether);
        for (uint256 w = 1; w <= 7; w++) {
            vm.warp((lockWindow + w) * WINDOW);
            assertEq(mediatorA.allowanceRemaining(_token()), 90 ether, "the refill is younger than 7 windows");
        }
        vm.warp((lockWindow + 8) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 100 ether);
    }

    /// Claim: a burn of a copy lowers its base at once. Shows: a matured supply of 1,000; bob burns 500; the next
    /// window allows 50. Matters: outflows stay conservative on the copy side.
    function test_minBase_aBurnLowersTheCopyBaseAtOnce() public {
        _mint(_token(), bob, 1_000 ether);
        address copy = mediatorB.bridgedTokenAddress(_token());
        _mature();
        assertEq(mediatorB.allowanceRemaining(copy), 100 ether);
        vm.startPrank(bob);
        MockERC20(copy).approve(address(mediatorB), 500 ether);
        mediatorB.relayTokens(copy, bob, 500 ether);
        vm.stopPrank();
        _nextWindow();
        assertEq(mediatorB.allowanceRemaining(copy), 50 ether);
    }

    /// Claim: after long gaps with no activity the stored inflows are read by their window, never as current: a lock
    /// followed by 100 idle windows counts in full; a slot of the ring that a later window reuses drops the old
    /// window's amount (it is matured by then) and keeps only the new one as young. Shows: a pool of 1,000 locked in
    /// window L, 100 windows idle: allowance 100; then 500 locked in window M and 300 in window M + 8 (the same slot):
    /// at M + 8 the allowance is 10% of 1,500 (the 300 is young, the 500 is 8 windows old). Matters: stale words cannot
    /// raise or freeze the base.
    function test_minBase_longGapsAndReusedSlotsReadByWindow() public {
        _lockNow(1_000 ether);
        vm.warp(block.timestamp + 100 * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 100 ether);
        uint256 m = block.timestamp / WINDOW;
        _lockNow(500 ether);
        vm.warp((m + 8) * WINDOW);
        _lockNow(300 ether);
        assertEq(mediatorA.allowanceRemaining(_token()), 150 ether, "the 500 counts, the 300 is young");
        vm.warp((m + 15) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 150 ether, "M + 15: the 300 is 7 windows old, not yet");
        vm.warp((m + 16) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 180 ether, "M + 16: all of it counts");
    }

    /// Claim: the ring holds 8 distinct words, so an inflow of window m is still young in window m + 7 even when window
    /// m + 7 records an inflow of its own. Shows: a matured pool of 1,000; 500 locked in window m and 300 in window
    /// m + 7: in m + 7 the allowance is 100 (both young), in m + 8 it is 150 (the 500 counts, the 300 is young). A ring
    /// of 7 words would let the 300 overwrite the 500 in m + 7 and allow 150 there. Matters: the length of the ring is
    /// K + 1; one word less over-allows.
    function test_minBase_theRingHoldsEightWindowsSoWindowMPlusSevenKeepsWindowM() public {
        _lock(1_000 ether);
        uint256 m = block.timestamp / WINDOW;
        _lockNow(500 ether);
        vm.warp((m + 7) * WINDOW);
        _lockNow(300 ether);
        assertEq(mediatorA.allowanceRemaining(_token()), 100 ether, "m + 7: the 500 and the 300 are young");
        vm.warp((m + 8) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 150 ether, "m + 8: the 500 counts");
    }

    /// Claim: young inflow is gross, not net, so a round trip (lock, then the same amount released back) keeps its
    /// amount young for 8 windows after it left; an attacker who cycles the whole allowance every window holds the base
    /// down, and never raises it. Shows: a matured pool of 1,000 that nobody else touches; for 40 windows mallory takes
    /// the whole allowance of the window (a release to her) and locks it straight back. Every window's allowance stays
    /// at most 10% of the 1,000 the pool really holds, and it settles at 10% of 1,000 / (1 + 7 x 0.1), about 58.8 (the
    /// locks of the 7 windows before are young when a window opens). Matters: the cycling throttles honest throughput;
    /// it never over-allows.
    function test_minBase_aRoundTripStaysYoungAndNeverRaisesTheAllowance() public {
        _lock(1_000 ether);
        address mallory = makeAddr("mallory");
        vm.prank(mallory);
        tokenA.approve(address(mediatorA), type(uint256).max);
        uint256 allowance;
        for (uint256 w = 0; w < 40; w++) {
            _nextWindow();
            allowance = mediatorA.allowanceRemaining(_token());
            assertLe(allowance, _share(1_000 ether), "never above the share of what the pool really holds");
            assertEq(mediatorA.mediatorBalance(_token()), 1_000 ether, "the round trips leave the pool as it was");
            _release(_token(), mallory, allowance);
            vm.prank(mallory);
            mediatorA.relayTokens(address(tokenA), mallory, allowance);
        }
        assertApproxEqAbs(allowance, 58.82 ether, 0.1 ether, "10% of 1,000 / 1.7");
    }

    /// Claim: a slot left stale for a multiple of 65,536 windows may read as young, which only lowers the base. Shows:
    /// 1,000 locked in window L, nothing until window L + 65,536: the allowance is 0 there (the word reads as young)
    /// and 100 in the window after next 7 more. Matters: the 16-bit window tag errs on the safe side.
    function test_minBase_aWindowTagThatWrapsOnlyLowersTheBase() public {
        _lockNow(1_000 ether);
        uint256 l = block.timestamp / WINDOW;
        vm.warp((l + 65_536) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 0, "reads as young: lower, never higher");
        vm.warp((l + 65_536 + 8) * WINDOW);
        assertEq(mediatorA.allowanceRemaining(_token()), 100 ether);
    }

    // ---------------------------------------------------------------- gas

    /// Claim: the bound adds a bounded cost to a release. Shows (printed): the gas of a plain release that opens a
    /// window, of one in an open window, and of a `releaseQueued` of one entry. Matters: the test plan asks for the
    /// release gas with the bound.
    function test_gas_ofAReleaseWithTheBound() public {
        _lock(1_000 ether);
        uint256 before = gasleft();
        _release(_token(), bob, 10 ether);
        uint256 opening = before - gasleft();
        before = gasleft();
        _release(_token(), carol, 10 ether);
        uint256 open = before - gasleft();
        _release(_token(), dave, 200 ether);
        _nextWindow();
        before = gasleft();
        mediatorA.releaseQueued(_token(), 1);
        uint256 payout = before - gasleft();
        emit log_named_uint("plain release, opens the window", opening);
        emit log_named_uint("plain release, window open", open);
        emit log_named_uint("releaseQueued, one entry", payout);
    }

    // ---------------------------------------------------------------- schedule (decision of 2026-12-07)

    /// @dev A new native token, alice's, approved on mediator A. Its age starts at its first lock in the test.
    function _freshToken() private returns (address token) {
        MockERC20 fresh = new MockERC20("Fresh", "FRS");
        fresh.mint(alice, 1_000_000 ether);
        vm.prank(alice);
        fresh.approve(address(mediatorA), type(uint256).max);
        return address(fresh);
    }

    function _lockOf(address token, uint256 value) private {
        vm.prank(alice);
        mediatorA.relayTokens(token, alice, value);
    }

    /// Claim: the share of a token by its age is the schedule of the amendment: uncapped below 30 windows, 25% from
    /// 30, 24% from 90, one point less every 30 windows, the floor from 510. Shows: each boundary the owner named (29/30,
    /// 89/90, 119/120, 479/480, 509/510) and far future. Matters: the cap of a token is what the decision says at each age.
    function test_schedule_theShareAtEachBoundary() public {
        ScheduleHarness harness = new ScheduleHarness();
        assertEq(harness.shareAt(0, SHARE_BPS), 0, "day 0 uncapped");
        assertEq(harness.shareAt(29, SHARE_BPS), 0, "day 29 uncapped");
        assertEq(harness.shareAt(30, SHARE_BPS), 2_500, "day 30 starts at 25%");
        assertEq(harness.shareAt(89, SHARE_BPS), 2_500, "day 89 still 25%");
        assertEq(harness.shareAt(90, SHARE_BPS), 2_400, "day 90 starts at 24%");
        assertEq(harness.shareAt(119, SHARE_BPS), 2_400, "day 119 still 24%");
        assertEq(harness.shareAt(120, SHARE_BPS), 2_300, "day 120 is 23%");
        assertEq(harness.shareAt(479, SHARE_BPS), 1_200, "day 479 is 12%");
        assertEq(harness.shareAt(480, SHARE_BPS), 1_100, "day 480 is 11%");
        assertEq(harness.shareAt(509, SHARE_BPS), 1_100, "day 509 still 11%");
        assertEq(harness.shareAt(510, SHARE_BPS), 1_000, "day 510 reaches the 10% floor");
        assertEq(harness.shareAt(5_000, SHARE_BPS), 1_000, "far future stays at the floor");
    }

    /// Claim: the floor of the mediator is the lowest share, whatever the phase. Shows: a floor of 20% lifts the far
    /// future and the first capped phase, and a floor of 5% leaves the schedule's own floor of 10%. Matters:
    /// `boundShareBps` is the final floor, so a test chain with another floor keeps a schedule that never goes below it.
    function test_schedule_theFloorIsTheLowestShare() public {
        ScheduleHarness harness = new ScheduleHarness();
        assertEq(harness.shareAt(600, 2_000), 2_000, "the floor lifts the far future");
        assertEq(harness.shareAt(40, 2_600), 2_600, "the floor lifts the first capped phase");
        assertEq(harness.shareAt(600, 500), 1_000, "a lower floor leaves the schedule's own 10% floor");
    }

    /// Claim: a native token's allowance follows its age from its first relay. Shows: a 10,000 lock, then the view of
    /// the allowance at each boundary. Matters: the phase a token is in is read from its first relay, not from the clock.
    function test_schedule_nativeAllowanceFollowsTheAgeFromTheFirstRelay() public {
        address token = _freshToken();
        uint256 start = block.timestamp;
        _lockOf(token, 10_000 ether);
        vm.warp(start + 29 * WINDOW);
        assertEq(mediatorA.allowanceRemaining(token), type(uint256).max, "day 29 is uncapped");
        vm.warp(start + 30 * WINDOW);
        assertEq(mediatorA.allowanceRemaining(token), 2_500 ether, "day 30: 25%");
        vm.warp(start + 89 * WINDOW);
        assertEq(mediatorA.allowanceRemaining(token), 2_500 ether, "day 89: 25%");
        vm.warp(start + 90 * WINDOW);
        assertEq(mediatorA.allowanceRemaining(token), 2_400 ether, "day 90: 24%");
        vm.warp(start + 120 * WINDOW);
        assertEq(mediatorA.allowanceRemaining(token), 2_300 ether, "day 120: 23%");
        vm.warp(start + 510 * WINDOW);
        assertEq(mediatorA.allowanceRemaining(token), 1_000 ether, "day 510: 10%");
        vm.warp(start + 5_000 * WINDOW);
        assertEq(mediatorA.allowanceRemaining(token), 1_000 ether, "far future: 10%");
    }

    /// Claim: in the uncapped days a release pays at once, whole, and nothing queues. Shows: 10,000 locked on day 0 and
    /// released whole on day 29. This is the residual of the decision: a false release of a young token is unbounded
    /// for its first 30 days.
    function test_schedule_aYoungNativeTokenPaysWholeAtOnce() public {
        address token = _freshToken();
        uint256 start = block.timestamp;
        _lockOf(token, 10_000 ether);
        vm.warp(start + 29 * WINDOW);
        _release(token, bob, 10_000 ether);
        assertEq(MockERC20(token).balanceOf(bob), 10_000 ether, "day 29 pays the whole record at once");
        assertEq(mediatorA.queueLength(token), 0, "nothing queues while uncapped");
        assertEq(mediatorA.mediatorBalance(token), 0, "the record is paid out");
    }

    /// Claim: on day 30 a release is capped at 25% of the matured base and the rest queues. Shows: 10,000 locked on
    /// day 0; a release of 10,000 exactly 30 windows later pays 2,500 and queues 7,500. Matters: the wiring of the age
    /// into a release (not only the views) is checked at the switch.
    function test_schedule_onDayThirtyAReleaseIsCappedAtAQuarter() public {
        address token = _freshToken();
        uint256 start = block.timestamp;
        _lockOf(token, 10_000 ether);
        vm.warp(start + 30 * WINDOW);
        _release(token, bob, 10_000 ether);
        assertEq(MockERC20(token).balanceOf(bob), 2_500 ether, "day 30 pays 25% of the base");
        assertEq(mediatorA.queueLength(token), 1, "the rest queues");
        assertEq(mediatorA.queuedTotal(token), 7_500 ether, "7,500 waits");
    }

    /// Claim: a token that was never relayed reads as uncapped in every view, because its first relay starts its age.
    /// Shows: currentShareBps is 0 and firstRelayAt is 0 for a fresh token. Matters: the views agree with what the
    /// first release will do.
    function test_schedule_aTokenNeverRelayedReadsUncapped() public {
        address token = _freshToken();
        assertEq(mediatorA.firstRelayAt(token), 0, "never relayed");
        assertEq(mediatorA.currentShareBps(token), 0, "uncapped");
        assertEq(mediatorA.allowanceRemaining(token), type(uint256).max, "the allowance view agrees");
    }

    /// Claim: the uncapped period can last up to one window more than 30, because windows are aligned to the clock and
    /// a window keeps the allowance of its first release. Shows: a first relay late in a window; the first release of
    /// the window in which the token turns 30 is still uncapped, and it pays whole. Matters: the documented residual
    /// is "uncapped for 30 to 31 days", not exactly 30.
    function test_schedule_theUncappedPeriodCanReachThirtyOneDays() public {
        uint256 windowStart = (block.timestamp / WINDOW + 1) * WINDOW;
        vm.warp(windowStart + WINDOW - 1 hours);
        address token = _freshToken();
        _lockOf(token, 10_000 ether);
        vm.warp(windowStart + 30 * WINDOW);
        _release(token, bob, 6_000 ether);
        vm.warp(windowStart + 31 * WINDOW - 2 hours);
        _release(token, bob, 4_000 ether);
        assertEq(MockERC20(token).balanceOf(bob), 10_000 ether, "the window that opened at age 29 stays uncapped");
        assertEq(mediatorA.queueLength(token), 0, "nothing queued");
    }

    /// Claim: the first relay sets the age once and nothing resets it, a native record emptied to zero included. Shows:
    /// a token relayed on day 0, emptied on day 5, relayed again on day 40 is still aged 40 days, so its share is 25%
    /// (a reset would make it uncapped). Matters: "first relay sets age once (never reset)".
    function test_schedule_theFirstRelayIsNeverReset() public {
        address token = _freshToken();
        uint256 start = block.timestamp;
        _lockOf(token, 10_000 ether);
        vm.warp(start + 5 * WINDOW);
        _release(token, bob, 10_000 ether);
        assertEq(mediatorA.mediatorBalance(token), 0, "the record is empty");
        vm.warp(start + 40 * WINDOW);
        _lockOf(token, 10_000 ether);
        vm.warp(start + 48 * WINDOW);
        assertEq(mediatorA.allowanceRemaining(token), 2_500 ether, "aged 40 days at the lock: 25%, not uncapped");
    }

    /// Claim: a copy's age starts at its first counted mint, and a burn that leaves a supply does not reset it. Shows:
    /// two holders mint on day 0, one burns on day 5, and on day 40 the supply of 1,000 has an allowance of 25% (250).
    /// Matters: the copy side uses the same schedule, and burns do not reset the copy's age.
    function test_schedule_aCopysAgeStartsAtItsFirstMintAndBurnsDoNotResetIt() public {
        address native = _freshToken();
        uint256 start = block.timestamp;
        _mint(native, bob, 1_000 ether);
        _mint(native, carol, 1_000 ether);
        address copy = mediatorB.bridgedTokenAddress(native);
        vm.warp(start + 5 * WINDOW);
        vm.startPrank(bob);
        MockERC20(copy).approve(address(mediatorB), type(uint256).max);
        mediatorB.relayTokens(copy, 1_000 ether);
        vm.stopPrank();
        vm.warp(start + 40 * WINDOW);
        assertEq(mediatorB.allowanceRemaining(copy), 250 ether, "aged 40 days: 25% of the supply of 1,000");
    }

    /// Claim: a queue made in the 25% phase is paid in line order when the share falls to 24%. Shows: 2,500 paid and
    /// 7,500 queued on day 30; on day 90 the queue pays 24% of the 7,500 that the record still holds (1,800), and 5,700
    /// remains. Matters: the queue carries across the phase boundary.
    function test_schedule_aQueueCarriesAcrossThePhaseBoundary() public {
        address token = _freshToken();
        uint256 start = block.timestamp;
        _lockOf(token, 10_000 ether);
        vm.warp(start + 30 * WINDOW);
        _release(token, bob, 10_000 ether);
        assertEq(mediatorA.queuedTotal(token), 7_500 ether, "the rest queues");

        vm.warp(start + 90 * WINDOW);
        mediatorA.releaseQueued(token, 10);
        assertEq(mediatorA.queuedTotal(token), 5_700 ether, "day 90 pays 1,800 of the queue; 5,700 still owed");
    }

    // ---------------------------------------------------------------- the views of the schedule

    /// Claim: a token that was never relayed has no first relay and reads as uncapped. Shows: `firstRelayAt` is zero and
    /// `currentShareBps` is zero (uncapped) for a fresh address. Matters: a view that reads a stranger's token as capped
    /// would mislead the explorer, and the first relay of a token is what starts its age.
    function test_views_aNeverRelayedTokenHasNoFirstRelayAndIsUncapped() public {
        address stranger = makeAddr("never relayed");
        assertEq(mediatorA.firstRelayAt(stranger), 0, "no first relay");
        assertEq(mediatorA.currentShareBps(stranger), 0, "uncapped");
    }

    /// Claim: `firstRelayAt` is the time of the first lock, and later locks do not move it. Shows: a lock at day 0 and a
    /// lock at day 20 give the time of day 0. Matters: the age of a token counts from its first relay, and only from it.
    function test_views_firstRelayAtIsTheFirstLockAndLaterLocksDoNotMoveIt() public {
        address token = _freshToken();
        uint256 start = block.timestamp;
        _lockOf(token, 1_000 ether);
        assertEq(mediatorA.firstRelayAt(token), start, "the first lock");
        vm.warp(start + 20 * WINDOW);
        _lockOf(token, 1_000 ether);
        assertEq(mediatorA.firstRelayAt(token), start, "a later lock keeps the first");
    }

    /// Claim: a copy's first relay is its first mint, and a later mint does not move it. Shows: a copy first minted at
    /// day 0 has `firstRelayAt` of day 0, and a second mint on day 5 does not move it. Matters: the copy side starts its
    /// age at its first counted mint, not at a later one.
    function test_views_aCopysFirstRelayIsItsFirstMint() public {
        address native = _freshToken();
        uint256 start = block.timestamp;
        _mint(native, bob, 1_000 ether);
        address copy = mediatorB.bridgedTokenAddress(native);
        assertEq(mediatorB.firstRelayAt(copy), start, "the first mint");
        vm.warp(start + 5 * WINDOW);
        _mint(native, carol, 1_000 ether);
        assertEq(mediatorB.firstRelayAt(copy), start, "a later mint keeps the first");
    }

    /// Claim: `currentShareBps` follows the schedule by the age of the token, and reads uncapped while it is young. Shows:
    /// 0 on day 0 and day 29, then 2,500 on day 30, 2,400 on day 90, and 1,000 on day 510. Matters: the explorer shows
    /// the share that the mediator applies, so the view and the release must agree at every boundary.
    function test_views_currentShareBpsFollowsTheScheduleByAge() public {
        address token = _freshToken();
        uint256 start = block.timestamp;
        _lockOf(token, 1_000 ether);
        assertEq(mediatorA.currentShareBps(token), 0, "day 0 uncapped");
        vm.warp(start + 29 * WINDOW);
        assertEq(mediatorA.currentShareBps(token), 0, "day 29 uncapped");
        vm.warp(start + 30 * WINDOW);
        assertEq(mediatorA.currentShareBps(token), 2_500, "day 30");
        vm.warp(start + 90 * WINDOW);
        assertEq(mediatorA.currentShareBps(token), 2_400, "day 90");
        vm.warp(start + 510 * WINDOW);
        assertEq(mediatorA.currentShareBps(token), 1_000, "day 510 is the floor");
    }

    /// Claim: `currentShareBps` of a copy is the same schedule, read from the copy's own first mint. Shows: a copy minted
    /// on day 0 reads uncapped on day 0 and 2,500 on day 30. Matters: the copy side is capped by the same rule.
    function test_views_currentShareBpsOfACopyUsesItsOwnFirstMint() public {
        address native = _freshToken();
        uint256 start = block.timestamp;
        _mint(native, bob, 1_000 ether);
        address copy = mediatorB.bridgedTokenAddress(native);
        assertEq(mediatorB.currentShareBps(copy), 0, "day 0 uncapped");
        vm.warp(start + 30 * WINDOW);
        assertEq(mediatorB.currentShareBps(copy), 2_500, "day 30");
    }

    /// Claim: a burn that empties a copy does not reset its first relay. Shows: a copy minted on day 0, emptied on day 5,
    /// still has `firstRelayAt` of day 0 and reads 2,500 on day 40 (a reset would read uncapped). Matters: the age of a
    /// copy is its history, not its supply.
    function test_views_aBurnToZeroDoesNotResetTheFirstRelayOfACopy() public {
        address native = _freshToken();
        uint256 start = block.timestamp;
        _mint(native, bob, 1_000 ether);
        address copy = mediatorB.bridgedTokenAddress(native);
        vm.warp(start + 5 * WINDOW);
        vm.startPrank(bob);
        MockERC20(copy).approve(address(mediatorB), type(uint256).max);
        mediatorB.relayTokens(copy, 1_000 ether);
        vm.stopPrank();
        assertEq(MockERC20(copy).totalSupply(), 0, "the copy is empty");
        assertEq(mediatorB.firstRelayAt(copy), start, "the first relay stays");
        vm.warp(start + 40 * WINDOW);
        assertEq(mediatorB.currentShareBps(copy), 2_500, "aged 40 days after the burn to zero");
    }
}
