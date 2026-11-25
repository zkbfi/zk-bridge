// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Test} from "forge-std/Test.sol";
import {TokenMediator} from "../../../src/hardened/mediator/TokenMediator.sol";
import {MockERC20} from "../../mocks/MockERC20.sol";
import {MediatorBuild} from "../utils/MediatorBuild.sol";
import {MockAMB} from "../mediator/utils/MediatorSupport.sol";

/// @notice Random locks, releases (plain and with a call), queue payouts and time steps against one mediator with the
/// forgery bound, for one native token. Every release goes to a fresh recipient, so what a recipient holds is what its
/// release paid. The handler mirrors where the mediator opens a window (the first release of a window that finds the
/// queue empty, or the first queue payout of a window) and adds up what each window counts.
contract ForgeryBoundHandler is Test {
    uint256 public constant SHARE_BPS = 1_000;
    uint256 public constant WINDOW = 1 days;
    address public constant REMOTE = address(0xBEEF);

    MockAMB public amb;
    TokenMediator public mediator;
    MockERC20 public token;
    address public alice = makeAddr("alice");

    address[] public recipients;
    uint256[] public values;

    uint256 public windowPlusOne;
    uint256 public windowAllowance;
    uint256 public windowCounted;
    /// @dev Set when a window counted more than its allowance; the invariant reads it.
    bool public overCounted;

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

    function lock(uint256 amount) external {
        amount = bound(amount, 1, 1e24);
        token.mint(alice, amount);
        vm.prank(alice);
        mediator.relayTokens(address(token), alice, amount);
    }

    function release(uint256 seed, bool withCall) external {
        uint256 available = mediator.mediatorBalance(address(token)) - mediator.queuedTotal(address(token));
        if (available == 0) return;
        uint256 value = bound(seed, 1, available);
        address recipient = address(uint160(0x100000 + recipients.length));
        recipients.push(recipient);
        values.push(value);
        bool queueWasEmpty = mediator.queueLength(address(token)) == 0;
        if (queueWasEmpty) _openIfNew();
        uint256 before = uncounted();
        bytes memory call = withCall
            ? abi.encodeCall(TokenMediator.handleNativeTokensAndCall, (address(token), recipient, value, "", 100_000))
            : abi.encodeCall(TokenMediator.handleNativeTokens, (address(token), recipient, value));
        (bool ok,) = amb.execute(
            address(mediator), call, REMOTE, bytes32(uint256(369)), keccak256(abi.encode(recipients.length)), gasleft()
        );
        require(ok, "release reverted");
        _count(value + before - uncounted());
    }

    function payQueue(uint256 maxEntries) external {
        maxEntries = bound(maxEntries, 1, 5);
        if (mediator.queueLength(address(token)) != 0) _openIfNew();
        uint256 before = uncounted();
        mediator.releaseQueued(address(token), maxEntries);
        _count(before - uncounted());
    }

    function wait(uint256 secondsAhead) external {
        vm.warp(block.timestamp + bound(secondsAhead, 1, 3 days));
    }

    /// @notice The sum of what no window has counted yet, over the queue.
    function uncounted() public view returns (uint256 sum) {
        uint256 head = mediator.queueHead(address(token));
        uint256 tail = head + mediator.queueLength(address(token));
        for (uint256 i = head; i < tail; i++) {
            (,,, uint256 remaining,,) = mediator.queuedReleaseAt(address(token), i);
            sum += remaining;
        }
    }

    function _openIfNew() private {
        uint256 current = block.timestamp / WINDOW + 1;
        if (current == windowPlusOne) return;
        windowPlusOne = current;
        uint256 base = mediator.mediatorBalance(address(token));
        windowAllowance = (base * SHARE_BPS + 9_999) / 10_000;
        windowCounted = 0;
    }

    function _count(uint256 counted) private {
        windowCounted += counted;
        if (windowCounted > windowAllowance) overCounted = true;
    }
}

/// @notice Invariants of the forgery bound (docs/superpowers/specs/2026-11-25-forgery-bound-design.md, test plan).
/// forge-config: default.invariant.runs = 32
/// forge-config: default.invariant.depth = 60
/// forge-config: default.invariant.fail-on-revert = true
/// forge-config: deep.invariant.runs = 2000
/// forge-config: deep.invariant.depth = 100
/// forge-config: deep.invariant.fail-on-revert = true
contract ForgeryBoundInvariantTest is StdInvariant, Test {
    ForgeryBoundHandler internal handler;

    function setUp() public {
        handler = new ForgeryBoundHandler();
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = ForgeryBoundHandler.lock.selector;
        selectors[1] = ForgeryBoundHandler.release.selector;
        selectors[2] = ForgeryBoundHandler.release.selector;
        selectors[3] = ForgeryBoundHandler.payQueue.selector;
        selectors[4] = ForgeryBoundHandler.payQueue.selector;
        selectors[5] = ForgeryBoundHandler.wait.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// Claim: what a window counts (paid at once, or counted against a queued entry) never passes the allowance of that
    /// window, a snapshot of `boundShareBps` of the record at the window's first release. Matters: the bound itself.
    function invariant_aWindowNeverCountsMoreThanItsAllowance() public view {
        assertFalse(handler.overCounted(), "a window counted more than its allowance");
    }

    /// Claim: the queue owes no more than the record, and the mediator holds exactly the record. Matters: the queue is
    /// backed (sum of queue <= mediatorBalance), and nothing leaves outside a release.
    function invariant_theQueueIsBackedByTheRecord() public view {
        TokenMediator mediator = handler.mediator();
        address token = address(handler.token());
        assertLe(mediator.queuedTotal(token), mediator.mediatorBalance(token), "queue > record");
        assertEq(handler.token().balanceOf(address(mediator)), mediator.mediatorBalance(token), "balance != record");
    }

    /// Claim: no entry is paid twice: each recipient holds at most the value of its release, and all of it once the
    /// queue is empty. Matters: a payout path that pays an entry again, or a piece twice, shows here.
    function invariant_noReleaseIsPaidTwice() public view {
        bool queueEmpty = handler.mediator().queueLength(address(handler.token())) == 0;
        for (uint256 i = 0; i < handler.recipientCount(); i++) {
            uint256 held = handler.token().balanceOf(handler.recipients(i));
            assertLe(held, handler.values(i), "a recipient holds more than its release");
            if (queueEmpty) assertEq(held, handler.values(i), "a release was not paid in full");
        }
    }
}
