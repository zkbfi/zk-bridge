import { flatShareAllowance, windowsToClear, type WindowAllowance } from "./share-schedule.js";
/**
 * The transfer planner: how a transfer that is larger than the destination can release now can be sent. The forgery bound
 * (docs/decisions/2026-11-25-forgery-bound-design.md) lets out a fixed share of a token per window. A release that is larger
 * than what is left in the window waits in a first-in-first-out queue, and a runner pays the queue each window. This file
 * only computes numbers from what the chain views say. It never blocks, limits or splits a send: the user picks.
 *
 * The planner reads these chain views, and nothing else: `allowanceRemaining(token)`, `queuedTotal(token)`, the base
 * (`mediatorBalance` or `totalSupply`), `boundShareBps()`, and `boundWindowSeconds()`.
 *
 * The share that a future window allows comes from the per-token schedule by token age (share-schedule.ts: a young token is
 * uncapped, and an older one steps down to a floor). It enters through {@link WindowAllowance}, a parameter of
 * {@link planTransfer}. Nothing else in this file depends on how that share is found.
 */

/**
 * The most windows the planner looks ahead. A plan that needs more is reported as too long to give, and no pieces are
 * listed for it. With a one day window this is about ten years.
 */
export const MAXIMUM_PLAN_WINDOWS = 3_650;

export type { WindowAllowance } from "./share-schedule.js";

/**
 * The allowance of every future window at one flat share of the base. It is the default until a schedule is passed to
 * {@link planTransfer}, and it ignores the age of the token.
 *
 * @param input The base and the share, in basis points.
 */
const flatWindowAllowance = (input: { readonly base: bigint; readonly shareBps: bigint }): WindowAllowance => () => flatShareAllowance(input);

/**
 * The amount that can arrive now as one release. While any queue of the token waits, a new release queues whole behind it
 * (src/hardened/mediator/TokenMediator.sol), so nothing arrives now, even when the window has allowance left. Otherwise the
 * window's remaining allowance arrives now.
 *
 * @param input The window's remaining allowance and the queue ahead.
 */
export const releasableNow = (input: { readonly allowanceNow: bigint; readonly queuedAhead: bigint }): bigint => (input.queuedAhead > 0n ? 0n : input.allowanceNow);

/** One piece of a split plan: how much is sent, and how many windows after today it is sent in (0 is today). */
export type PlanPiece = { readonly dayOffset: number; readonly amount: bigint };

/**
 * The split plan. Each piece arrives whole. `pace` says whether the windows let pieces out: `steady` when the whole amount
 * can be split, `none` when no future window allows anything, `too-long` when the amount needs more than
 * {@link MAXIMUM_PLAN_WINDOWS} windows.
 */
export type SplitPlan =
  | {
      readonly pace: "steady";
      /** The pieces in order. Their amounts add up to the whole amount. */
      readonly pieces: readonly PlanPiece[];
      /** How many windows after today the last piece is sent in. */
      readonly lastDayOffset: number;
    }
  | {
      readonly pace: "none";
      /** No pieces: no future window allows anything. */
      readonly pieces: readonly [];
      readonly lastDayOffset: null;
    }
  | {
      readonly pace: "too-long";
      /** No pieces: the windows cannot finish the amount within {@link MAXIMUM_PLAN_WINDOWS}. */
      readonly pieces: readonly [];
      readonly lastDayOffset: null;
    };

/**
 * The plan for a transfer that does not fit now. It is null when the amount fits what can be released now (see
 * {@link releasableNow}), so the planner shows nothing.
 */
export type TransferPlan = {
  readonly amount: bigint;
  /** What arrives now: nothing while a queue waits, otherwise the window's allowance up to the amount. */
  readonly arrivesNow: bigint;
  /** The rest of the amount, which waits in the queue. Always above zero: a plan exists only when not all of it arrives now. */
  readonly queuedRest: bigint;
  /** What the queue owes ahead of this transfer. */
  readonly queuedAhead: bigint;
  /**
   * How many windows after today the whole queue and the rest of this transfer are paid in full: the "send at once" estimate.
   * Null when no window allows anything, or the wait is longer than {@link MAXIMUM_PLAN_WINDOWS}.
   */
  readonly windowsToPaidInFull: number | null;
  /** The split plan for the same amount. */
  readonly split: SplitPlan;
};

/** The inputs of {@link planTransfer}. Amounts are base units of the token on the destination. */
export type TransferPlanInput = {
  /** The amount the user wants to send. */
  readonly amount: bigint;
  /** `allowanceRemaining(token)` now. */
  readonly allowanceNow: bigint;
  /** `queuedTotal(token)`: what the queue owes now. */
  readonly queuedAhead: bigint;
  /** The base of the bound now (see {@link WindowAllowanceInput}). */
  readonly base: bigint;
  /**
   * The share of the base one window lets out, in basis points: `boundShareBps()` now, and later the token's current share.
   * Zero means the token is uncapped, and then there is no plan.
   */
  readonly shareBps: bigint;
  /** The allowance of a future window. Defaults to {@link estimateWindowAllowance}. */
  readonly windowAllowance?: WindowAllowance;
};

/**
 * The split of the amount into pieces, one per window. The queue ahead is paid first in each window. A piece is sent only
 * once no queue waits, so it takes what is left of a window after the queue is paid, up to the rest of the amount. A window
 * that still owes queue, or that pays the queue and leaves nothing, sends no piece. So the pieces start in the window that
 * clears the queue.
 *
 * @param input The amounts, the bound and the future-window allowance.
 */
const splitAmount = (input: Required<Pick<TransferPlanInput, "amount" | "allowanceNow" | "queuedAhead" | "windowAllowance">>): SplitPlan => {
  const pieces: PlanPiece[] = [];
  let lastDayOffset = 0;
  let remaining = input.amount;
  let queueLeft = input.queuedAhead;
  let futureRoomSeen = false;
  for (let windowsAhead = 0; windowsAhead <= MAXIMUM_PLAN_WINDOWS && remaining > 0n; windowsAhead += 1) {
    const paidBefore = input.queuedAhead - queueLeft + (input.amount - remaining);
    const allowance = windowsAhead === 0 ? input.allowanceNow : input.windowAllowance(windowsAhead, paidBefore);
    const paidAhead = queueLeft < allowance ? queueLeft : allowance;
    queueLeft -= paidAhead;
    const room = allowance - paidAhead;
    if (windowsAhead > 0 && room > 0n) futureRoomSeen = true;
    const piece = room < remaining ? room : remaining;
    if (piece === 0n) continue;
    pieces.push({ dayOffset: windowsAhead, amount: piece });
    lastDayOffset = windowsAhead;
    remaining -= piece;
  }
  if (remaining === 0n) return { pace: "steady", pieces, lastDayOffset };
  if (futureRoomSeen) return { pace: "too-long", pieces: [], lastDayOffset: null };
  return { pace: "none", pieces: [], lastDayOffset: null };
};

/**
 * The plan for a transfer, or null when the amount fits what can be released now. Pure: it reads nothing and sends nothing.
 * A zero or negative amount has no plan.
 *
 * @param input The amount, the chain views and the bound. See {@link TransferPlanInput}.
 */
export const planTransfer = (input: TransferPlanInput): TransferPlan | null => {
  if (input.amount <= 0n || input.shareBps === 0n) return null;
  const windowAllowance = input.windowAllowance ?? flatWindowAllowance({ base: input.base, shareBps: input.shareBps });
  const arrivesNow = releasableNow({ allowanceNow: input.allowanceNow, queuedAhead: input.queuedAhead });
  if (input.amount <= arrivesNow) return null;
  const queuedRest = input.amount - arrivesNow;
  const windowsToPaidInFull = windowsToClear({
    owed: input.queuedAhead + input.amount,
    allowanceNow: input.allowanceNow,
    windowAllowance,
    maximumWindows: MAXIMUM_PLAN_WINDOWS,
  });
  const split = splitAmount({ amount: input.amount, allowanceNow: input.allowanceNow, queuedAhead: input.queuedAhead, windowAllowance });
  return { amount: input.amount, arrivesNow, queuedRest, queuedAhead: input.queuedAhead, windowsToPaidInFull, split };
};
