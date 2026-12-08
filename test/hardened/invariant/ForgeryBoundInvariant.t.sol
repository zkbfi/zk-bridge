// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Test} from "forge-std/Test.sol";
import {TokenMediator} from "../../../src/hardened/mediator/TokenMediator.sol";
import {BoundScheduleLib} from "../../../src/hardened/mediator/BoundScheduleLib.sol";
import {UNCAPPED_SHARE_BPS} from "../../../src/hardened/mediator/MediatorPayloads.sol";
import {MockERC20} from "../../mocks/MockERC20.sol";
import {MediatorBuild} from "../utils/MediatorBuild.sol";
import {MockAMB} from "../mediator/utils/MediatorSupport.sol";

/// @notice Random locks, releases (plain and with a call), queue payouts, burns and time steps against one mediator
/// with the forgery bound, for one native token (unlocks) and one bridged copy (mints). Every release goes to a fresh
/// recipient, so what a recipient holds (plus what it burned) is what its release paid. The share of each token follows
/// the schedule by its age (`BoundScheduleLib`, amendment of 2026-12-07): the handler starts each token's age at its
/// first relay, as the mediator does, and takes the share in force at the window's first counting action.
/// @dev The model of the allowance is the handler's own, kept from its own books, not read from the mediator: what was
/// locked and paid out of the native token, what was counted and burned of the copy, and the inflow of each window (the
/// locks of the native token, the counts of the copy). The matured base of a window is what the books hold less the
/// inflow of that window and of the 7 windows before (K = 7, decision of 2026-12-04), at least zero. Beside it the
/// handler checks the owner's words as written, "smallest matured base over the last 7 windows": before every action it
/// samples the base with the earlier one-window lag (the books less the inflow of the window and the one before), and a
/// window may count no more than the share of the smallest sample of that window (up to its opening) and of the 6
/// windows before. The only thing the handler reads from the mediator is what each action counted (the release value
/// less what its queue entries still wait for), which is what it checks.
contract ForgeryBoundHandler is Test {
    uint256 public constant SHARE_BPS = 1_000;
    uint256 public constant WINDOW = 1 days;
    address public constant REMOTE = address(0xBEEF);
    /// @dev The native token on the other chain whose copy the mediator mints.
    address public constant REMOTE_TOKEN = address(0xC0FFEE);

    /// @dev K: an inflow counts toward the base once it is this many full windows old.
    uint256 public constant MATURITY_WINDOWS = 7;

    /// @dev The books and the model of one token.
    struct Model {
        /// @dev `block.timestamp` of the first relay of the token (zero before it), as the mediator records it.
        uint256 firstSeen;
        /// @dev The share in force for the open window, from the age of the token (`UNCAPPED_SHARE_BPS`: no cap).
        uint256 shareBps;
        mapping(uint256 window => uint256) inflow;
        /// @dev One plus the smallest one-window-lag base sampled in a window (zero: no sample).
        mapping(uint256 window => uint256) sampleMinPlusOne;
        uint256 literalMin;
        bool literalKnown;
        bool literalViolated;
        uint256 window;
        bool open;
        uint256 base;
        bool empty;
        uint256 counted;
        uint256 countingActions;
        bool violated;
    }

    MockAMB public amb;
    TokenMediator public mediator;
    MockERC20 public token;
    address public copy;
    address public alice = makeAddr("alice");

    address[] public recipients;
    uint256[] public values;
    address[] public copyRecipients;
    uint256[] public copyValues;
    mapping(address => uint256) public burnedBy;

    // The books, kept by the handler.
    uint256 public locked;
    uint256 public copyCounted;
    uint256 public copyBurned;

    Model internal _nativeModel;
    Model internal _copyModel;

    constructor() {
        amb = new MockAMB(1, 369);
        TokenMediator.MediatorTerms memory terms;
        terms.bridge = address(amb);
        terms.remoteMediator = REMOTE;
        terms.boundShareBps = SHARE_BPS;
        terms.boundWindowSeconds = WINDOW;
        mediator = MediatorBuild.deploy(terms, "Chain B");
        token = new MockERC20("Native", "NAT");
        vm.prank(alice);
        token.approve(address(mediator), type(uint256).max);
    }

    function recipientCount() external view returns (uint256) {
        return recipients.length;
    }

    function copyRecipientCount() external view returns (uint256) {
        return copyRecipients.length;
    }

    function violated() external view returns (bool nativeOver, bool copyOver) {
        return (_nativeModel.violated, _copyModel.violated);
    }

    function literalViolated() external view returns (bool nativeOver, bool copyOver) {
        return (_nativeModel.literalViolated, _copyModel.literalViolated);
    }

    /// @dev Samples both tokens before every action (see the contract's notes).
    modifier sampled() {
        _sample(_nativeModel, _nativeBooks());
        _sample(_copyModel, copyCounted - copyBurned);
        _;
    }

    // ---------------------------------------------------------------- actions

    function lock(uint256 amount) external sampled {
        amount = bound(amount, 1, 1e24);
        token.mint(alice, amount);
        vm.prank(alice);
        mediator.relayTokens(address(token), alice, amount);
        if (_nativeModel.firstSeen == 0) _nativeModel.firstSeen = block.timestamp;
        locked += amount;
        _nativeModel.inflow[_now()] += amount;
    }

    function release(uint256 seed, bool withCall) external sampled {
        uint256 available = mediator.mediatorBalance(address(token)) - mediator.queuedTotal(address(token));
        if (available == 0) return;
        uint256 value = bound(seed, 1, available);
        address recipient = address(uint160(0x100000 + recipients.length));
        recipients.push(recipient);
        values.push(value);
        uint256 books = _nativeBooks();
        uint256 before = uncounted(address(token));
        bytes memory call = withCall
            ? abi.encodeCall(TokenMediator.handleNativeTokensAndCall, (address(token), recipient, value, "", 100_000))
            : abi.encodeCall(TokenMediator.handleNativeTokens, (address(token), recipient, value));
        _execute(call, recipients.length);
        _count(_nativeModel, books, value + before - uncounted(address(token)), false);
    }

    function mintCopy(uint256 seed, bool withCall) external sampled {
        uint256 value = bound(seed, 1, 1e24);
        address recipient = address(uint160(0x200000 + copyRecipients.length));
        copyRecipients.push(recipient);
        copyValues.push(value);
        uint256 books = copyCounted - copyBurned;
        uint256 before = copy == address(0) ? 0 : uncounted(copy);
        bytes memory call = withCall
            ? abi.encodeCall(
                TokenMediator.deployAndHandleBridgedTokensAndCall,
                (REMOTE_TOKEN, "Remote", "REM", 18, recipient, value, "", 100_000)
            )
            : abi.encodeCall(
                TokenMediator.deployAndHandleBridgedTokens, (REMOTE_TOKEN, "Remote", "REM", 18, recipient, value)
            );
        _execute(call, 1_000_000 + copyRecipients.length);
        if (copy == address(0)) copy = mediator.bridgedTokenAddress(REMOTE_TOKEN);
        if (_copyModel.firstSeen == 0) _copyModel.firstSeen = block.timestamp;
        _count(_copyModel, books, value + before - uncounted(copy), true);
    }

    function payQueue(uint256 maxEntries, bool ofCopy) external sampled {
        maxEntries = bound(maxEntries, 1, 5);
        address which = ofCopy ? copy : address(token);
        if (which == address(0)) return;
        Model storage model = ofCopy ? _copyModel : _nativeModel;
        uint256 books = ofCopy ? copyCounted - copyBurned : _nativeBooks();
        uint256 before = uncounted(which);
        mediator.releaseQueued(which, maxEntries);
        _count(model, books, before - uncounted(which), ofCopy);
    }

    /// @notice A holder of the copy bridges part of it back: the mediator burns it.
    function burnCopy(uint256 who, uint256 amount) external sampled {
        if (copyRecipients.length == 0) return;
        address holder = copyRecipients[bound(who, 0, copyRecipients.length - 1)];
        uint256 held = MockERC20(copy).balanceOf(holder);
        if (held == 0) return;
        amount = bound(amount, 1, held);
        vm.startPrank(holder);
        MockERC20(copy).approve(address(mediator), amount);
        mediator.relayTokens(copy, holder, amount);
        vm.stopPrank();
        burnedBy[holder] += amount;
        copyBurned += amount;
    }

    function wait(uint256 secondsAhead) external sampled {
        vm.warp(block.timestamp + bound(secondsAhead, 1, 3 days));
    }

    /// @notice Moves on by 1 to 9 whole windows, so inflows land exactly 7, 8 or 9 windows apart (the edges of the
    /// ring of inflow words) more often than random seconds would put them.
    function waitWindows(uint256 windows) external sampled {
        vm.warp(block.timestamp + bound(windows, 1, MATURITY_WINDOWS + 2) * WINDOW);
    }

    // ---------------------------------------------------------------- reads

    /// @notice The sum of what no window has counted yet, over the queue of `which`.
    function uncounted(address which) public view returns (uint256 sum) {
        uint256 head = mediator.queueHead(which);
        uint256 tail = head + mediator.queueLength(which);
        for (uint256 i = head; i < tail; i++) {
            (,,, uint256 remaining,,) = mediator.queuedReleaseAt(which, i);
            sum += remaining;
        }
    }

    /// @notice What the native books hold: locked, less what reached the recipients.
    function _nativeBooks() internal view returns (uint256) {
        uint256 paid;
        for (uint256 i = 0; i < recipients.length; i++) {
            paid += token.balanceOf(recipients[i]);
        }
        return locked - paid;
    }

    // ---------------------------------------------------------------- the model

    function _now() internal view returns (uint256) {
        return block.timestamp / WINDOW;
    }

    /// @dev The base with the one-window lag of the amendment before this one, kept as the smallest per window.
    function _sample(Model storage model, uint256 books) internal {
        uint256 current = _now();
        uint256 young = model.inflow[current] + (current == 0 ? 0 : model.inflow[current - 1]);
        uint256 base = books > young ? books - young : 0;
        uint256 stored = model.sampleMinPlusOne[current];
        if (stored == 0 || base + 1 < stored) model.sampleMinPlusOne[current] = base + 1;
    }

    /// @dev The smallest sample of the current window and of the 6 windows before; `known` is false with no sample.
    function _literalMin(Model storage model) internal view returns (uint256 smallest, bool known) {
        uint256 current = _now();
        for (uint256 i = 0; i < MATURITY_WINDOWS && i <= current; i++) {
            uint256 stored = model.sampleMinPlusOne[current - i];
            if (stored == 0) continue;
            if (!known || stored - 1 < smallest) smallest = stored - 1;
            known = true;
        }
    }

    /// @dev Adds what an action counted to its window and checks it. The base of a window is taken from the books as
    /// they stood right before the first action that counted anything in it: the books less the inflow of this window
    /// and of the 7 windows before, at least zero. (Within a window the books only fall, less young inflow: a payout or
    /// a burn lowers them, and a lock or a count is young. An action before that counted nothing had an allowance of
    /// zero, after which the window counts nothing.) A window may count at most the share of that base, rounded up; a
    /// copy that held nothing then may count one action, of any size, and nothing else.
    function _count(Model storage model, uint256 booksBefore, uint256 counted, bool isCopy) internal {
        if (counted == 0) return;
        uint256 current = _now();
        if (!model.open || model.window != current) {
            model.open = true;
            model.window = current;
            uint256 young;
            for (uint256 i = 0; i <= MATURITY_WINDOWS && i <= current; i++) {
                young += model.inflow[current - i];
            }
            model.base = booksBefore > young ? booksBefore - young : 0;
            model.shareBps = _shareInForce(model.firstSeen);
            (model.literalMin, model.literalKnown) = _literalMin(model);
            model.empty = booksBefore == 0;
            model.counted = 0;
            model.countingActions = 0;
        }
        if (isCopy) {
            copyCounted += counted;
            model.inflow[current] += counted;
        }
        model.counted += counted;
        model.countingActions += 1;
        if (model.shareBps == UNCAPPED_SHARE_BPS) return;
        if (isCopy && model.empty) {
            if (model.countingActions > 1) model.violated = true;
            return;
        }
        // The share of the base, plus one for the rounding up.
        if (model.counted > model.base * model.shareBps / 10_000 + 1) model.violated = true;
        // The owner's words: the share of the smallest matured base over the last 7 windows.
        if (model.literalKnown && model.counted > model.literalMin * model.shareBps / 10_000 + 1) {
            model.literalViolated = true;
        }
    }

    /// @dev The share of the schedule for a token first relayed at `firstSeen`, at the time of this action. Ages count
    /// whole windows from the first relay, as the mediator counts them (`BoundScheduleLib.shareBps`).
    function _shareInForce(uint256 firstSeen) internal view returns (uint256) {
        uint256 ageWindows = (block.timestamp - firstSeen) / WINDOW;
        return BoundScheduleLib.scheduledShareBps(ageWindows, SHARE_BPS);
    }

    function _execute(bytes memory call, uint256 salt) internal {
        (bool ok,) = amb.execute(
            address(mediator), call, REMOTE, bytes32(uint256(369)), keccak256(abi.encode("message", salt)), gasleft()
        );
        require(ok, "release reverted");
    }
}

/// @notice Invariants of the forgery bound (docs/decisions/2026-11-25-forgery-bound-design.md, test plan).
/// forge-config: default.invariant.runs = 32
/// forge-config: default.invariant.depth = 80
/// forge-config: default.invariant.fail-on-revert = true
/// forge-config: deep.invariant.runs = 2000
/// forge-config: deep.invariant.depth = 100
/// forge-config: deep.invariant.fail-on-revert = true
contract ForgeryBoundInvariantTest is StdInvariant, Test {
    ForgeryBoundHandler internal handler;

    function setUp() public {
        handler = new ForgeryBoundHandler();
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](11);
        selectors[0] = ForgeryBoundHandler.lock.selector;
        selectors[1] = ForgeryBoundHandler.lock.selector;
        selectors[2] = ForgeryBoundHandler.release.selector;
        selectors[3] = ForgeryBoundHandler.release.selector;
        selectors[4] = ForgeryBoundHandler.mintCopy.selector;
        selectors[5] = ForgeryBoundHandler.mintCopy.selector;
        selectors[6] = ForgeryBoundHandler.payQueue.selector;
        selectors[7] = ForgeryBoundHandler.payQueue.selector;
        selectors[8] = ForgeryBoundHandler.burnCopy.selector;
        selectors[9] = ForgeryBoundHandler.wait.selector;
        selectors[10] = ForgeryBoundHandler.waitWindows.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// Claim: what a window counts for a token (paid at once, or counted against a queued entry) never passes the share
    /// of that window's matured base, plus 1 for the rounding up. The base comes from the handler's own books: the
    /// native token's locks less what reached its recipients, or the copy's counts less its burns, less the inflow of
    /// this window and of the 7 windows before. A copy that held nothing counts one release whole and nothing else in
    /// that window. Matters: the bound itself, with the maturity rule, checked against a model that is not the code.
    function invariant_aWindowNeverCountsMoreThanTheShareOfItsMaturedBase() public view {
        (bool nativeOver, bool copyOver) = handler.violated();
        assertFalse(nativeOver, "the native token counted more than the model allows");
        assertFalse(copyOver, "the copy counted more than the model allows");
    }

    /// Claim: what a window counts never passes the share of the smallest matured base over the last 7 windows, in the
    /// owner's words of 2026-12-04: the smallest of the one-window-lag bases sampled before every action in the window
    /// (up to the window's opening) and in the 6 windows before. A copy that held nothing is excepted as above.
    /// Matters: the rule as built (inflows count once 7 full windows old) is never above the rule as the owner said it.
    function invariant_aWindowNeverCountsMoreThanTheShareOfTheSmallestBaseOverSevenWindows() public view {
        (bool nativeOver, bool copyOver) = handler.literalViolated();
        assertFalse(nativeOver, "the native token counted more than the smallest base over 7 windows allows");
        assertFalse(copyOver, "the copy counted more than the smallest base over 7 windows allows");
    }

    /// Claim: the queue owes no more than the record, and the mediator holds exactly the record. Matters: the queue is
    /// backed (sum of queue <= mediatorBalance), and nothing leaves outside a release.
    function invariant_theQueueIsBackedByTheRecord() public view {
        TokenMediator mediator = handler.mediator();
        address token = address(handler.token());
        assertLe(mediator.queuedTotal(token), mediator.mediatorBalance(token), "queue > record");
        assertEq(handler.token().balanceOf(address(mediator)), mediator.mediatorBalance(token), "balance != record");
    }

    /// Claim: the copy's supply is what the windows counted, less what was burned and what an entry with a call
    /// counted and has not minted yet. Matters: the copy mints only what the bound counted.
    function invariant_theCopyMintsOnlyWhatWasCounted() public view {
        address copy = handler.copy();
        if (copy == address(0)) return;
        assertLe(MockERC20(copy).totalSupply() + handler.copyBurned(), handler.copyCounted(), "minted > counted");
        if (handler.mediator().queueLength(copy) == 0) {
            assertEq(MockERC20(copy).totalSupply() + handler.copyBurned(), handler.copyCounted(), "counted, not minted");
        }
    }

    /// Claim: no entry is paid twice: each recipient holds (with what it burned) at most the value of its release, and
    /// all of it once its queue is empty. Matters: a payout path that pays an entry again, or a piece twice, shows here.
    function invariant_noReleaseIsPaidTwice() public view {
        bool queueEmpty = handler.mediator().queueLength(address(handler.token())) == 0;
        for (uint256 i = 0; i < handler.recipientCount(); i++) {
            uint256 held = handler.token().balanceOf(handler.recipients(i));
            assertLe(held, handler.values(i), "a recipient holds more than its release");
            if (queueEmpty) assertEq(held, handler.values(i), "a release was not paid in full");
        }
        address copy = handler.copy();
        if (copy == address(0)) return;
        bool copyQueueEmpty = handler.mediator().queueLength(copy) == 0;
        for (uint256 i = 0; i < handler.copyRecipientCount(); i++) {
            address recipient = handler.copyRecipients(i);
            uint256 had = MockERC20(copy).balanceOf(recipient) + handler.burnedBy(recipient);
            assertLe(had, handler.copyValues(i), "a copy recipient got more than its release");
            if (copyQueueEmpty) assertEq(had, handler.copyValues(i), "a copy release was not paid in full");
        }
    }
}
