/**
 * What the Bridge screen says about a transfer that the forgery bound may hold: the line under the amount field, the choice
 * that Max and "Arrives now" make, and the line in the review. Every sentence uses the words of plan-copy.ts, so the Bridge
 * and the planner agree. Nothing here blocks a send: a release that is larger than the window waits in the queue, and a
 * runner pays it window by window.
 */
import { planTransfer, releasableNow, scheduledWindowAllowance, type TransferPlan } from "@zkb/data";
import type { QueueReading } from "../queue/queue-port";
import { amountWithSymbol, windowCount, type PlanToken } from "./plan-copy";

/** The inputs of {@link boundPlanFor}. Amounts are base units of the token on the destination. */
export type BoundPlanInput = {
  /** The amount to send, or null when none is typed. */
  readonly amount: bigint | null;
  /** The queue and bound of the token on the destination, as read now (null when unreadable or unbounded). */
  readonly reading: QueueReading | null;
  /** Unix seconds now. */
  readonly now: number;
  /** True when the transfer carries a call: its release then waits whole, never in parts. */
  readonly withCall: boolean;
};

/**
 * The plan for an amount on this queue, or null when the amount fits what arrives now, the token is uncapped, or nothing
 * is read. A transfer with a call has no part that arrives now: its plan says the whole amount waits.
 *
 * @param input The amount, the queue reading, the clock and whether a call rides along.
 */
export const boundPlanFor = (input: BoundPlanInput): TransferPlan | null => {
  const { amount, reading, now, withCall } = input;
  if (amount === null || amount <= 0n || reading === null) return null;
  const windowAllowance = scheduledWindowAllowance({
    base: reading.base,
    shrinking: !reading.isCopy,
    firstRelayAt: reading.firstRelayAt,
    floorBps: reading.floorBps,
    windowSeconds: reading.windowSeconds,
    now: BigInt(now),
  });
  const plan = planTransfer({ amount, allowanceNow: reading.allowanceNow, queuedAhead: reading.total, base: reading.base, shareBps: reading.shareBps, windowAllowance });
  if (plan === null || !withCall) return plan;
  return { ...plan, arrivesNow: 0n, queuedRest: amount };
};

/**
 * What arrives now for a whole transfer: the window's allowance, or nothing while a queue waits.
 *
 * @param reading The queue reading of the token.
 */
export const releasableOf = (reading: QueueReading): bigint => releasableNow({ allowanceNow: reading.allowanceNow, queuedAhead: reading.total });

/**
 * The amount that the "Arrives now" choice fills. Null when the choice is not offered: no reading, a transfer with a call
 * (it waits whole), or nothing arrives now.
 *
 * @param input The queue reading and whether a call rides along.
 */
export const arrivesNowChoiceOf = (input: { readonly reading: QueueReading | null; readonly withCall: boolean }): bigint | null => {
  const { reading, withCall } = input;
  if (reading === null || withCall) return null;
  const releasable = releasableOf(reading);
  return releasable > 0n ? releasable : null;
};

/** The inputs of the sentences that describe a plan. */
export type BoundSentenceInput = {
  /** The plan from {@link boundPlanFor}. Null when nothing needs saying. */
  readonly plan: TransferPlan | null;
  /** The token the user sends: every amount is in this token. */
  readonly token: PlanToken;
  /** The destination's name, as the planner names it. */
  readonly destinationName: string;
  /** The window length in seconds. */
  readonly windowSeconds: number;
  /** True when the transfer carries a call. */
  readonly withCall: boolean;
};

/**
 * When the rest of a plan is expected, as a sentence. A plan that no window can pay gives no time.
 *
 * @param plan The plan.
 * @param windowSeconds The window length in seconds.
 */
const arrivalSentence = (plan: TransferPlan, windowSeconds: number): string => {
  if (plan.windowsToPaidInFull === null) return "No time can be given: the bound allows nothing in the windows that come.";
  if (plan.windowsToPaidInFull === 0) return "It can be paid in full in this window, when a runner pays the queue.";
  return `It arrives in at least ${windowCount(plan.windowsToPaidInFull, windowSeconds)}. It can take longer when many tokens arrived in the last 7 days.`;
};

/**
 * The line under the amount field: what arrives now, what waits, and when the rest is expected. It says the whole amount
 * waits when a queue is ahead or a call rides along. Null when the planner shows nothing.
 *
 * @param input The plan and its context.
 */
export const boundLineOf = (input: BoundSentenceInput): string | null => {
  const { plan, token, destinationName, windowSeconds, withCall } = input;
  if (plan === null) return null;
  const arrival = arrivalSentence(plan, windowSeconds);
  const whole = amountWithSymbol(plan.amount, token);
  if (withCall) return `This transfer carries a call, so all ${whole} waits in line on ${destinationName} until one window can pay it whole. ${arrival}`;
  if (plan.queuedAhead > 0n) return `The whole ${whole} waits behind ${amountWithSymbol(plan.queuedAhead, token)} already in line on ${destinationName}. ${arrival}`;
  if (plan.arrivesNow > 0n) return `Arrives now: up to ${amountWithSymbol(plan.arrivesNow, token)}, if nobody else sends first. The rest, ${amountWithSymbol(plan.queuedRest, token)}, waits in line. ${arrival}`;
  return `Nothing arrives now on ${destinationName}: this window lets out nothing. The whole ${whole} waits in line. ${arrival}`;
};

/**
 * The line in the review, which states the waiting part plainly: how much waits, behind what, when it is expected, and that a
 * runner pays the queue and anyone can trigger the payout. Null when nothing waits.
 *
 * @param input The plan and its context.
 */
export const reviewWaitOf = (input: BoundSentenceInput): string | null => {
  const { plan, token, destinationName, windowSeconds, withCall } = input;
  if (plan === null) return null;
  const waiting = `${amountWithSymbol(plan.queuedRest, token)} waits in line on ${destinationName}`;
  const behind = plan.queuedAhead > 0n ? `, behind ${amountWithSymbol(plan.queuedAhead, token)} already in line` : "";
  const whole = withCall ? ", whole, because this transfer carries a call" : "";
  return `${waiting}${behind}${whole}. ${arrivalSentence(plan, windowSeconds)} A runner pays the queue each window, and anyone can trigger the payout.`;
};
