/**
 * The per-token schedule of the forgery bound, as the explorer reads it. It mirrors `BoundScheduleLib` in
 * src/hardened/mediator/BoundScheduleLib.sol (docs/decisions/2026-11-25-forgery-bound-design.md, amendment of 2026-12-07):
 * a token's age counts in whole windows from its first relay on the mediator, and the age sets its share of the base.
 * Ages below 30 windows are uncapped; 30 to 89 get 25%; from 90 the share is 24%, less 1 point for each whole 30 windows,
 * down to 10% at 510. The mediator's own `boundShareBps` is a floor under every capped phase.
 *
 * Everything here is a pure function. The chain views (`currentShareBps`, `firstRelayAt`, `boundShareBps`) are read
 * elsewhere; this file only turns them into the numbers a wait or a plan needs.
 */

/** A share of zero means the token is uncapped (`UNCAPPED_SHARE_BPS` on the mediator). */
export const UNCAPPED_SHARE_BPS = 0n;

/** The allowance an uncapped window has: no limit that a release can reach. */
export const UNCAPPED_WINDOW_ALLOWANCE = (1n << 256n) - 1n;

/** Ages below this many windows are uncapped (30 windows: days 0 to 30 on mainnet and testnet). */
export const UNCAPPED_WINDOWS = 30;
/** The share, in basis points, from `UNCAPPED_WINDOWS` up to `STEP_START_WINDOW` (25%). */
export const FIRST_CAP_BPS = 2_500n;
/** The first age of the stepped phase (day 90). */
export const STEP_START_WINDOW = 90;
/** The share at `STEP_START_WINDOW` (24%). */
export const STEP_START_BPS = 2_400n;
/** The length of one step, in windows (30 days). */
export const STEP_WINDOWS = 30;
/** The reduction at each step, in basis points (1 point). */
export const STEP_BPS = 100n;
/** The lowest share of the schedule, in basis points (10%, reached at 510 windows). */
export const STEP_FLOOR_BPS = 1_000n;

/**
 * The share of a token of the given age, in basis points, or `UNCAPPED_SHARE_BPS` while the token is young. Never below
 * `floorBps` once capped. Mirrors `BoundScheduleLib.scheduledShareBps`.
 *
 * @param ageWindows Whole windows since the first relay of the token.
 * @param floorBps The mediator's `boundShareBps()`.
 */
export const scheduledShareBps = (ageWindows: number, floorBps: bigint): bigint => {
  if (ageWindows < UNCAPPED_WINDOWS) return UNCAPPED_SHARE_BPS;
  let share = FIRST_CAP_BPS;
  if (ageWindows >= STEP_START_WINDOW) {
    const reduction = BigInt(Math.floor((ageWindows - STEP_START_WINDOW) / STEP_WINDOWS)) * STEP_BPS;
    share = reduction + STEP_FLOOR_BPS < STEP_START_BPS ? STEP_START_BPS - reduction : STEP_FLOOR_BPS;
  }
  return share > floorBps ? share : floorBps;
};

/**
 * The age of a token in whole windows at a moment. A token never relayed (`firstRelayAt` zero) has no age, so it is
 * uncapped: callers check that before asking. A moment before the first relay counts as age zero.
 *
 * @param firstRelayAt The first relay of the token, in Unix seconds (`firstRelayAt(token)`).
 * @param at The moment, in Unix seconds.
 * @param windowSeconds The length of a window, in seconds.
 */
export const ageWindowsAt = (firstRelayAt: bigint, at: bigint, windowSeconds: bigint): number => {
  if (at <= firstRelayAt) return 0;
  return Number((at - firstRelayAt) / windowSeconds);
};

/**
 * The share of a token at a moment, in basis points (`currentShareBps` as the schedule computes it). A token never relayed
 * reads as uncapped.
 *
 * @param input The first relay, the moment, the window and the mediator's floor.
 */
export const shareAt = (input: { readonly firstRelayAt: bigint; readonly at: bigint; readonly windowSeconds: bigint; readonly floorBps: bigint }): bigint => {
  if (input.firstRelayAt === 0n) return UNCAPPED_SHARE_BPS;
  return scheduledShareBps(ageWindowsAt(input.firstRelayAt, input.at, input.windowSeconds), input.floorBps);
};

/**
 * What a future window allows, in base units of the token. `windowsAhead` is 1 for the window after the current one, and
 * `paidBefore` is what the token has released in total before that window (a native token's base falls with each release,
 * so the allowance of a later window can be smaller). The current window is never asked for: its allowance is
 * `allowanceRemaining`.
 */
export type WindowAllowance = (windowsAhead: number, paidBefore: bigint) => bigint;

/** The inputs of {@link windowsToClear}. Amounts are base units of the token. */
export type WindowsToClearInput = {
  /** What is owed in total, including what is ahead in the queue. */
  readonly owed: bigint;
  /** The current window's remaining allowance. */
  readonly allowanceNow: bigint;
  /** The allowance of each future window. */
  readonly windowAllowance: WindowAllowance;
  /** The most windows to look ahead. */
  readonly maximumWindows: number;
};

/**
 * How many windows after the current one it takes to pay what is owed: the first window whose allowance covers what is
 * left. It is 0 when the current window covers it. Null when no window within `maximumWindows` covers it. This is the one
 * loop that both the queue estimate and the transfer planner use.
 *
 * @param input The amounts, the allowances and the look-ahead limit.
 */
export const windowsToClear = (input: WindowsToClearInput): number | null => {
  if (input.owed <= input.allowanceNow) return 0;
  let remaining = input.owed - input.allowanceNow;
  for (let windowsAhead = 1; windowsAhead <= input.maximumWindows; windowsAhead += 1) {
    const paidBefore = input.owed - remaining;
    remaining -= input.windowAllowance(windowsAhead, paidBefore);
    if (remaining <= 0n) return windowsAhead;
  }
  return null;
};

/**
 * The allowance of each future window, from the schedule: the share at the start of that window (the whole windows since
 * the first relay), applied to the base. A native token's base falls by what was already paid (`shrinking`). An uncapped
 * window allows everything. Rounded up, as the mediator rounds its allowance.
 *
 * @param input The base and the schedule inputs.
 */
export const scheduledWindowAllowance = (input: {
  readonly base: bigint;
  readonly shrinking: boolean;
  readonly firstRelayAt: bigint;
  readonly floorBps: bigint;
  readonly windowSeconds: bigint;
  readonly now: bigint;
}): WindowAllowance => {
  const currentWindowStart = input.now - (input.now % input.windowSeconds);
  return (windowsAhead, paidBefore) => {
    const windowStart = currentWindowStart + BigInt(windowsAhead) * input.windowSeconds;
    const share = shareAt({ firstRelayAt: input.firstRelayAt, at: windowStart, windowSeconds: input.windowSeconds, floorBps: input.floorBps });
    if (share === UNCAPPED_SHARE_BPS) return UNCAPPED_WINDOW_ALLOWANCE;
    return flatShareAllowance({ base: baseAfter(input.base, input.shrinking, paidBefore), shareBps: share });
  };
};

/** The base after a release of `paidBefore`, for a native token (`shrinking`); a bridged copy's base is kept. */
const baseAfter = (base: bigint, shrinking: boolean, paidBefore: bigint): bigint => {
  if (!shrinking) return base;
  return base > paidBefore ? base - paidBefore : 0n;
};

/**
 * The allowance of a window that takes a share of a base, rounded up. Used by the planner until a schedule is passed.
 *
 * @param input The base and the share, in basis points.
 */
export const flatShareAllowance = (input: { readonly base: bigint; readonly shareBps: bigint }): bigint => (input.base * input.shareBps + 9_999n) / 10_000n;

/**
 * The first moment a token is capped: 30 windows after its first relay. Null when the token has never been relayed, since
 * its age has not started.
 *
 * @param input The first relay in Unix seconds (zero when never) and the window length.
 */
export const cappedFromAt = (input: { readonly firstRelayAt: bigint; readonly windowSeconds: bigint }): bigint | null =>
  input.firstRelayAt === 0n ? null : input.firstRelayAt + BigInt(UNCAPPED_WINDOWS) * input.windowSeconds;

/** A step of the schedule: from `at` (Unix seconds) the share is `shareBps`. */
export type ScheduleStep = { readonly at: bigint; readonly shareBps: bigint };

/**
 * The next step down of a capped token: the first moment its share is lower, and that share. Null while the token is young
 * (uncapped, see {@link cappedFromAt}), never relayed, or at the floor, where the share does not fall further.
 *
 * @param input The first relay, the moment, the window length and the mediator's floor.
 */
export const nextStepOf = (input: { readonly firstRelayAt: bigint; readonly at: bigint; readonly windowSeconds: bigint; readonly floorBps: bigint }): ScheduleStep | null => {
  if (input.firstRelayAt === 0n) return null;
  const age = ageWindowsAt(input.firstRelayAt, input.at, input.windowSeconds);
  if (age < UNCAPPED_WINDOWS) return null;
  const nextAge = age < STEP_START_WINDOW ? STEP_START_WINDOW : STEP_START_WINDOW + (Math.floor((age - STEP_START_WINDOW) / STEP_WINDOWS) + 1) * STEP_WINDOWS;
  const next = scheduledShareBps(nextAge, input.floorBps);
  if (next >= scheduledShareBps(age, input.floorBps)) return null;
  return { at: input.firstRelayAt + BigInt(nextAge) * input.windowSeconds, shareBps: next };
};
