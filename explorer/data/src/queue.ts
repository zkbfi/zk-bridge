import { amountOf, numberOf, tokenView, type TokenIndex } from "./api-views.js";
import { scheduledWindowAllowance, windowsToClear } from "./share-schedule.js";

/**
 * The queue of the forgery bound, as the explorer and the dapp show it (docs/decisions/2026-11-25-forgery-bound-design.md,
 * rules 4 to 6 and 9). A release that is larger than what the window of its token allows waits in a queue on the
 * destination mediator and is paid window by window. What this file holds is information only: it never blocks or limits a
 * send, a delivery or a payout.
 */

/**
 * How many windows a deposit needs, at most, before it counts toward the base of the bound: an inflow counts once it is
 * 7 full windows old, so 7 to 8 windows after it lands (amendment 2026-12-05; `BOUND_MATURITY_WINDOWS` on the mediator
 * is 7). The estimate's upper figure uses the longer case.
 */
export const QUEUE_MATURITY_WINDOWS = 8;

/** Windows after which an estimate stops counting. A wait that long is shown as "not within a year". */
const MAXIMUM_WINDOWS = 5_000;

/** What the estimate of a wait needs. Amounts are base units of the token. */
export type QueueWaitInput = {
  /** What the release still owes together with every entry ahead of it (`queuedReleaseAt` remaining, head first). */
  readonly owed: bigint;
  /** `allowanceRemaining(token)` now. */
  readonly allowanceNow: bigint;
  /** The base of the bound now: `mediatorBalance` of a native token, `totalSupply` of a bridged copy. */
  readonly base: bigint;
  /** `boundShareBps()`: the floor under every capped phase of the schedule (the mediator's own floor, not the token's share). */
  readonly floorBps: bigint;
  /** `firstRelayAt(token)` in Unix seconds, zero when never relayed. The schedule measures the age of the token from it. */
  readonly firstRelayAt: bigint;
  /** `boundWindowSeconds()`. */
  readonly windowSeconds: bigint;
  /** Unix seconds now. */
  readonly now: bigint;
  /** True for a native token: each release lowers the base. A bridged copy's base is kept as it is, which is the longer wait. */
  readonly shrinking: boolean;
};

/** When a queued amount is expected to be paid. */
export type QueueWait =
  /** The allowance of the current window covers it: anyone can pay it now. */
  | { readonly kind: "now" }
  /** `seconds` from now at the usual pace, and `latestSeconds` when recent deposits are still maturing. */
  | { readonly kind: "later"; readonly seconds: number; readonly latestSeconds: number }
  /** The schedule allows nothing within the look-ahead (zero base, or too many windows). */
  | { readonly kind: "unknown" };

/**
 * When `owed` is expected to be paid. The current window pays what `allowanceRemaining` says. Each following window pays
 * what the schedule of the token allows at the start of that window (see `scheduledWindowAllowance`), so a token that
 * becomes capped later, or steps down, is paid at its later pace. Windows are fixed, so the first future window starts at
 * the next multiple of the window length. It is an estimate: it takes the base now as the matured base.
 *
 * @param input The amounts, the bound and the clock.
 */
export const estimateQueueWait = (input: QueueWaitInput): QueueWait => {
  if (input.owed <= input.allowanceNow) return { kind: "now" };
  const windows = windowsToClear({
    owed: input.owed,
    allowanceNow: input.allowanceNow,
    windowAllowance: scheduledWindowAllowance({
      base: input.base,
      shrinking: input.shrinking,
      firstRelayAt: input.firstRelayAt,
      floorBps: input.floorBps,
      windowSeconds: input.windowSeconds,
      now: input.now,
    }),
    maximumWindows: MAXIMUM_WINDOWS,
  });
  if (windows === null) return { kind: "unknown" };
  const untilBoundary = input.windowSeconds - (input.now % input.windowSeconds);
  const seconds = Number(untilBoundary + BigInt(windows - 1) * input.windowSeconds);
  return { kind: "later", seconds, latestSeconds: seconds + QUEUE_MATURITY_WINDOWS * Number(input.windowSeconds) };
};

/**
 * A duration in the words of a reader: "about 40 minutes", "about 5 hours", "about 3 days".
 *
 * @param seconds The duration.
 */
export const approximateDuration = (seconds: number): string => {
  const unit = (count: number, name: string): string => `about ${count} ${name}${count === 1 ? "" : "s"}`;
  if (seconds < 5_400) return unit(Math.max(1, Math.round(seconds / 60)), "minute");
  if (seconds < 129_600) return unit(Math.round(seconds / 3_600), "hour");
  return unit(Math.round(seconds / 86_400), "day");
};

/** One row of the indexer's `queued_releases` table. */
export type QueuedRow = {
  readonly messageId: string;
  readonly chainId: number;
  readonly token: string;
  readonly recipient: string;
  /** What the entry owed when it queued. */
  readonly value: bigint;
  /** What the entry still waited for at the last event. */
  readonly remaining: bigint;
  readonly queueIndex: bigint;
  /** `open` while it waits, `paid` once nothing remains, `failed` when the token refused the payout (`ReleaseFailed`). */
  readonly state: string;
  readonly queuedTransactionHash: string;
  readonly queuedTimestamp: bigint;
  readonly updatedTimestamp: bigint;
};

/** A queued release as the API shows it. */
export const queuedView = (row: QueuedRow, index: TokenIndex) => ({
  messageId: row.messageId,
  chainId: row.chainId,
  token: tokenView(row.chainId, row.token, index),
  recipient: row.recipient,
  value: amountOf(row.value),
  remaining: amountOf(row.remaining),
  paid: amountOf(row.value - row.remaining),
  queueIndex: numberOf(row.queueIndex),
  state: row.state,
  transactionHash: row.queuedTransactionHash,
  queuedAt: numberOf(row.queuedTimestamp),
  updatedAt: numberOf(row.updatedTimestamp),
});
