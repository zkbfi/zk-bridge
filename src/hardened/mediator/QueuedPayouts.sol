// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MediatorPayloads} from "./MediatorPayloads.sol";

/// @title QueuedPayouts
/// @notice The payout of the queue of a token, and the retry of its parked entries: the receiving side of
/// `TokenMediator.releaseQueued` and `TokenMediator.releaseParked`. A native payment that the recipient refuses parks its
/// entry (`ReleaseParked`); a parked entry is paid again by `releaseParked`, to its recipient only. It shares the bound
/// and the payment of `MediatorPayloads`.
/// @dev An external library, linked into `TokenMediator` next to `MediatorPayloads`, so that each creation stays under the
/// per-transaction gas cap of EIP-7825 (16,777,216) with 10% room. It runs with DELEGATECALL in the storage of the
/// mediator, under the release guard of the mediator.
library QueuedPayouts {
    /// @notice Pays the queue of a token from the allowance of the current window, head first, for at most
    /// `maxEntries` entries (`TokenMediator.releaseQueued`). It stops at an entry that the window cannot complete. A
    /// native payment that the recipient refuses parks its entry (`ReleaseParked`), gives back the allowance it counted,
    /// and the line goes on with the next entry in the same call. A parked entry keeps its slot but no longer holds the
    /// line: a new release may take the window allowance ahead of it, and nothing gives it priority (owner's decision of
    /// 2026-12-11), so a recipient that stays refused never blocks the others. While a token is paused every payout is
    /// refused, so this call parks each entry it reaches.
    /// @dev Runs with DELEGATECALL in the storage of the mediator, under the release guard of the mediator.
    function payQueue(
        mapping(address => MediatorPayloads.TokenBound) storage bounds,
        mapping(address => MediatorPayloads.NativeRecord) storage native,
        MediatorPayloads.Bound memory bound,
        uint256 maxEntries
    ) external {
        MediatorPayloads.TokenBound storage b = bounds[bound.token];
        for (uint256 i = 0; i < maxEntries; i++) {
            if (b.head == b.tail) break;
            if (!_payEntry(b, native, bound, b.head)) break;
        }
    }

    /// @notice Pays a parked release again (`TokenMediator.releaseParked`). A parked plain entry holds no allowance: the
    /// window of this call counts its whole uncounted value, so the payment is at most what that window allows. An
    /// entry with a call keeps the count it reached and moves its whole value once nothing is left uncounted. A refusal
    /// reverts with `ReleaseRefused`, and the entry stays parked.
    /// @dev Runs with DELEGATECALL in the storage of the mediator, under the release guard of the mediator.
    function releaseParked(
        mapping(address => MediatorPayloads.TokenBound) storage bounds,
        mapping(address => MediatorPayloads.NativeRecord) storage native,
        MediatorPayloads.Bound memory bound,
        uint256 index
    ) external {
        MediatorPayloads.TokenBound storage b = bounds[bound.token];
        if (!b.queue[index].parked) revert MediatorPayloads.NotParked(bound.token, index);
        _payEntry(b, native, bound, index);
    }

    /// @dev Counts the allowance of the current window against the entry at `index` and pays what the count allows.
    /// Returns true when the entry left the line (paid whole, or parked after a refusal), so the next entry may follow.
    /// A refusal of a native entry that is not parked yet parks it. A refusal of a parked entry reverts. A refused copy
    /// ends its entry with `ReleaseFailed`, as a refused mint always did.
    function _payEntry(
        MediatorPayloads.TokenBound storage b,
        mapping(address => MediatorPayloads.NativeRecord) storage native,
        MediatorPayloads.Bound memory bound,
        uint256 index
    ) private returns (bool complete) {
        MediatorPayloads.QueuedRelease storage entry = b.queue[index];
        uint256 counted = MediatorPayloads._count(b, native, bound, entry.remaining);
        entry.remaining -= counted;
        complete = entry.remaining == 0;
        uint256 payNow = entry.withCall ? (complete ? entry.value : 0) : counted;
        if (payNow != 0 && !MediatorPayloads._pay(native, bound, _releaseOf(entry, payNow))) {
            if (entry.parked) revert MediatorPayloads.ReleaseRefused(bound.token, entry.recipient, payNow);
            _refuseHead(b, bound, counted, index);
            return true;
        }
        if (counted != 0) {
            emit MediatorPayloads.QueuedReleasePaid(
                bound.token, entry.recipient, counted, entry.messageId, entry.remaining
            );
        }
        if (payNow == 0) return false;
        bool parked = entry.parked;
        if (parked) b.parkedTotal -= payNow;
        else b.queuedTotal -= payNow;
        entry.value -= payNow;
        if (!complete) return false;
        delete b.queue[index];
        if (!parked) b.head = uint64(index) + 1;
        return true;
    }

    /// @dev A refused payment at the head of a queue. A native entry is parked: it keeps everything it owes and leaves the
    /// line. A plain entry gives back the allowance it counted (nothing left the mediator), so it waits uncounted, and the
    /// next entry may use that allowance in the same call. An entry with a call keeps its count (its value moves whole
    /// once complete, so the count of an earlier window stays spent). A bridged copy's entry ends with `ReleaseFailed`.
    /// The writes here stay within `TRANSFER_GAS_RESERVE_AMOUNT`, so a refusal always leaves the gas to park.
    function _refuseHead(
        MediatorPayloads.TokenBound storage b,
        MediatorPayloads.Bound memory bound,
        uint256 counted,
        uint256 index
    ) private {
        MediatorPayloads.QueuedRelease storage entry = b.queue[index];
        uint256 owed = entry.value;
        address recipient = entry.recipient;
        bytes32 messageId = entry.messageId;
        if (bound.bridged) {
            MediatorPayloads._leaveHead(b);
            emit MediatorPayloads.ReleaseFailed(bound.token, recipient, owed, messageId);
            return;
        }
        if (!entry.withCall) {
            b.allowanceLeft += counted;
            entry.remaining = owed;
        }
        entry.parked = true;
        MediatorPayloads._leaveHead(b);
        b.parkedTotal += owed;
        emit MediatorPayloads.ReleaseParked(bound.token, recipient, owed, messageId, index);
    }

    /// @dev The payment of `payNow` from a queued entry, as a release.
    function _releaseOf(MediatorPayloads.QueuedRelease storage entry, uint256 payNow)
        private
        view
        returns (MediatorPayloads.Release memory)
    {
        return MediatorPayloads.Release(
            entry.recipient, payNow, entry.messageId, entry.withCall, entry.callbackGas, entry.data
        );
    }
}
