// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MediatorPayloads, UNCAPPED_SHARE_BPS} from "./MediatorPayloads.sol";

/// @title BoundScheduleLib
/// @notice The per-token schedule of the forgery bound, and the first relay of each token that the schedule measures
/// its age from (docs/decisions/2026-11-25-forgery-bound-design.md, amendment of 2026-12-07). Its functions are
/// internal, so they compile into `TokenMediator`: no creation of its own. It has no owner and no storage of its own: the
/// first relay is written in the storage of the mediator (the `TokenBound` record of a token).
/// @dev Fixed at deployment, so the mediator stays immutable. Every constant is in windows, so a test chain with
/// another window keeps the same shape. The schedule, by age in whole windows since the first relay of the token:
/// - below `UNCAPPED_WINDOWS` (30, days 0 to 30 on mainnet and testnet): uncapped, no share;
/// - from 30 to 89: `FIRST_CAP_BPS` (25%);
/// - from `STEP_START_WINDOW` (90): `STEP_START_BPS` (24%), less `STEP_BPS` (1 point) for each whole `STEP_WINDOWS`
///   (30) windows after day 90, until `STEP_FLOOR_BPS` (10%) is reached at day 510.
/// The mediator's own `boundShareBps` is a floor under every phase of the schedule (see `shareBps`).
library BoundScheduleLib {
    /// @dev Ages below this many windows are uncapped (30 windows: days 0 to 30 on mainnet and testnet).
    uint256 internal constant UNCAPPED_WINDOWS = 30;
    /// @dev The share of a token, in basis points, for ages from `UNCAPPED_WINDOWS` up to `STEP_START_WINDOW` (25%).
    uint256 internal constant FIRST_CAP_BPS = 2_500;
    /// @dev The first age of the stepped phase (day 90). The share at this age is `STEP_START_BPS`.
    uint256 internal constant STEP_START_WINDOW = 90;
    /// @dev The share of a token, in basis points, at `STEP_START_WINDOW` (24%).
    uint256 internal constant STEP_START_BPS = 2_400;
    /// @dev The length of one step of the stepped phase, in windows (30 days).
    uint256 internal constant STEP_WINDOWS = 30;
    /// @dev The reduction of the share at each step, in basis points (1 point).
    uint256 internal constant STEP_BPS = 100;
    /// @dev The lowest share of the schedule, in basis points (10%, reached at 510 windows). The mediator's own floor,
    /// `boundShareBps`, can raise a phase but the schedule never goes below this.
    uint256 internal constant STEP_FLOOR_BPS = 1_000;

    /// @notice Records the first relay of a token: the first call sets `firstSeen` to `block.timestamp`, and later calls
    /// change nothing. A token that burns to zero keeps its age.
    /// @param record The `TokenBound` record of the token, in the storage of the mediator.
    function markFirstRelay(MediatorPayloads.TokenBound storage record) internal {
        if (record.firstSeen == 0) record.firstSeen = uint64(block.timestamp);
    }

    /// @notice The share of the bound for a token now, in basis points, or `UNCAPPED_SHARE_BPS` while
    /// the token is young. A token never relayed (`firstSeen` zero) reads as uncapped, because its first relay starts
    /// its age; every relay marks the token first, so a release never sees zero.
    /// @param record The `TokenBound` record of the token, in the storage of the mediator.
    /// @param windowSeconds The length of a window, in seconds.
    /// @param floorBps The lowest share the mediator allows, in basis points (`boundShareBps`).
    /// @return The share in basis points.
    function shareBps(MediatorPayloads.TokenBound storage record, uint256 windowSeconds, uint256 floorBps)
        internal
        view
        returns (uint256)
    {
        if (record.firstSeen == 0) return UNCAPPED_SHARE_BPS;
        uint256 ageWindows = (block.timestamp - record.firstSeen) / windowSeconds;
        return scheduledShareBps(ageWindows, floorBps);
    }

    /// @notice The share of the bound for a token of the given age, in basis points, or `UNCAPPED_SHARE_BPS` while the
    /// token is young. Chosen reading (owner, 2026-12-07): the 25% phase lasts until day 90, then the steps start.
    /// Never below `floorBps`. Ages are at most 2**64 windows, so nothing overflows.
    /// @param ageWindows The whole windows since the first relay of the token.
    /// @param floorBps The lowest share the mediator allows, in basis points.
    /// @return share The share in basis points, or `UNCAPPED_SHARE_BPS`.
    function scheduledShareBps(uint256 ageWindows, uint256 floorBps) internal pure returns (uint256 share) {
        if (ageWindows < UNCAPPED_WINDOWS) return UNCAPPED_SHARE_BPS;
        share = FIRST_CAP_BPS;
        unchecked {
            if (ageWindows >= STEP_START_WINDOW) {
                uint256 reduction = (ageWindows - STEP_START_WINDOW) / STEP_WINDOWS * STEP_BPS;
                share = reduction + STEP_FLOOR_BPS < STEP_START_BPS ? STEP_START_BPS - reduction : STEP_FLOOR_BPS;
            }
        }
        return share > floorBps ? share : floorBps;
    }
}
