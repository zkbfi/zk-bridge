/**
 * The words of the transfer planner. Plain sentences that say what happens: what arrives now, what waits, when it is paid,
 * and what the user can do. Nothing here blocks or limits a send. The planner informs and offers; the user picks.
 * Every time given is a lower bound, because the share of a future window may change, and the base of a future window falls when many tokens arrived in the last 7 days.
 */
import { groupedAmountText } from "../bridge/bridge-model";
import type { PlanPiece, SplitPlan, TransferPlan } from "@zkb/data";
import { shareClause } from "../queue/queue-model";
import type { QueueReading } from "../queue/queue-port";
import type { NextPiece, StoredPlan } from "./plan-store";

/** How many pieces the split detail lists before it says how many more there are. */
export const LISTED_PIECE_LIMIT = 7;

/** A token as the sentences name it. */
export type PlanToken = { readonly symbol: string; readonly decimals: number };

/**
 * A count and the name of a window: "1 day", "3 days". A window of one day is named "day"; any other length is "window".
 *
 * @param count How many windows.
 * @param windowSeconds The window length in seconds.
 */
export const windowCount = (count: number, windowSeconds: number): string => {
  const unit = windowSeconds === 86_400 ? "day" : "window";
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};

/**
 * A token amount with its symbol: "100 USDC".
 *
 * @param value The amount in base units.
 * @param token The token.
 */
export const amountWithSymbol = (value: bigint, token: PlanToken): string => `${groupedAmountText(value, token.decimals)} ${token.symbol}`;

/**
 * When a piece is sent, as a short label: "Today", "In 1 day", "In 3 days".
 *
 * @param dayOffset Windows after today.
 * @param windowSeconds The window length in seconds.
 */
export const dayLabel = (dayOffset: number, windowSeconds: number): string => (dayOffset === 0 ? "Today" : `In ${windowCount(dayOffset, windowSeconds)}`);

/** The inputs that the send-at-once and split copy need. */
export type PlanCopyInput = {
  readonly plan: TransferPlan;
  readonly token: PlanToken;
  readonly destinationName: string;
  /** How many releases wait on the destination now. */
  readonly queueEntries: number;
  readonly windowSeconds: number;
};

/**
 * The lines of the send-at-once choice: what arrives now, what waits, when the rest is expected, and what the user needs to do.
 *
 * @param input The plan and its context.
 */
export const sendAtOnceLines = (input: PlanCopyInput): readonly string[] => {
  const { plan, token, destinationName, windowSeconds } = input;
  const arrives = plan.arrivesNow === 0n ? `Nothing arrives on ${destinationName} now.` : `${amountWithSymbol(plan.arrivesNow, token)} arrives on ${destinationName} now.`;
  const waiting = `${amountWithSymbol(plan.queuedRest, token)} waits in the queue on ${destinationName}.`;
  const timing =
    plan.windowsToPaidInFull === null
      ? "No time can be given: the bound allows nothing in the windows that come, so no estimate is possible."
      : `The queue is expected to pay the rest in at least ${windowCount(plan.windowsToPaidInFull, windowSeconds)}. It can take longer when many tokens arrived in the last 7 days.`;
  return [arrives, waiting, timing, "A runner pays the queue each window, so you do not need to do anything. The queued part cannot be cancelled."];
};

/** The inputs of the one status line above the planner's choices. */
export type PlanStatusInput = {
  readonly destinationName: string;
  /** The token the user sends: every amount in the line is in this token. */
  readonly token: PlanToken;
  /** The queue of the token on the destination, as read now. */
  readonly reading: QueueReading;
  /** Unix seconds now. */
  readonly now: number;
};

/**
 * The one line above the planner's choices: what the destination can release now, or the releases already queued, then this
 * token's share and its next step. "PulseChain can release 1,240 zETH today (this token: 25% per day, 24% from 14 March)."
 *
 * @param input The token, the queue and the destination.
 */
export const planStatusLine = (input: PlanStatusInput): string => {
  const { destinationName, token, reading, now } = input;
  const clause = `(this token: ${shareClause(reading, now)})`;
  if (reading.length > 0n) {
    const count = Number(reading.length);
    const head = `${count} ${count === 1 ? "release" : "releases"} already ${count === 1 ? "waits" : "wait"} on ${destinationName} (${amountWithSymbol(reading.total, token)} in total), so yours would wait behind ${count === 1 ? "it" : "them"}`;
    return `${head} ${clause}.`;
  }
  const window = reading.windowSeconds === 86_400n ? "today" : "in this window";
  const head = reading.allowanceNow === 0n ? `${destinationName} can release nothing ${window}` : `${destinationName} can release ${amountWithSymbol(reading.allowanceNow, token)} ${window}`;
  return `${head} ${clause}.`;
};

/**
 * The lines that say what a split plan is, with the pieces. A plan that the windows cannot finish has no pieces, and its line says why.
 *
 * @param input The plan and its context.
 */
export const splitLines = (input: PlanCopyInput): readonly string[] => {
  const { split } = input.plan;
  const { destinationName, windowSeconds } = input;
  if (split.pace === "none") return [`${destinationName} lets out nothing in the windows that come, so no plan of pieces can be made. The queue still pays each window when the bound allows something.`];
  if (split.pace === "too-long") return ["This amount would need more windows than the planner looks ahead at the current share, so no full plan is listed."];
  const queueNote = input.plan.queuedAhead > 0n ? [`A queue waits on ${destinationName}, so no piece is sent until it is paid. The first piece follows the window that clears it.`] : [];
  return [
    `Send it in ${split.pieces.length} ${split.pieces.length === 1 ? "piece" : "pieces"}, one each window. Each piece arrives whole, and the rest stays in your wallet until its turn.`,
    `The last piece is due in at least ${windowCount(split.lastDayOffset, windowSeconds)}. Later windows may allow less when many tokens arrived in the last 7 days.`,
    ...queueNote,
  ];
};

/**
 * The piece rows of a split plan, as "Today: 100 USDC": the first few, then a count of the rest.
 *
 * @param pieces The pieces in order.
 * @param token The token.
 * @param windowSeconds The window length in seconds.
 */
export const pieceRows = (pieces: readonly PlanPiece[], token: PlanToken, windowSeconds: number): readonly string[] => {
  const listed = pieces.slice(0, LISTED_PIECE_LIMIT).map((piece) => `${dayLabel(piece.dayOffset, windowSeconds)}: ${amountWithSymbol(piece.amount, token)}`);
  const rest = pieces.length - LISTED_PIECE_LIMIT;
  return rest > 0 ? [...listed, `and ${rest} more`] : listed;
};

/** The note under the split choice, which says that the plan stays in this browser. */
export const PLAN_KEPT_NOTE = "The plan is kept in this browser. Each window this page offers the next piece, and you can drop the plan at any time.";

/** The note on a plan that could not be kept, because the browser refused storage. */
export const PLAN_NOT_KEPT_NOTE = "This browser would not keep the plan, so it lasts only while this page stays open.";

/**
 * The heading of a kept plan: "Your plan: 2 of 5 pieces sent".
 *
 * @param plan The kept plan.
 */
export const resumeHeading = (plan: StoredPlan): string => `Your plan for ${plan.symbol}: ${plan.sentCount} of ${plan.pieces.length} ${plan.pieces.length === 1 ? "piece" : "pieces"} sent.`;

/**
 * When the next piece is due, as a sentence. Null when every piece is marked sent.
 *
 * @param next The next piece, or null.
 * @param windowSeconds The window length in seconds.
 */
export const dueLine = (next: NextPiece | null, windowSeconds: number): string => {
  if (next === null) return "Every piece is marked as sent.";
  if (next.dueNow) return "The next piece is due now.";
  return `The next piece is due in at least ${windowCount(next.windowsUntilDue, windowSeconds)}. It can take longer when many tokens arrived in the last 7 days.`;
};

/** What dropping a plan does, as a sentence. */
export const DROP_NOTE = "Dropping the plan forgets the schedule. Pieces that were already sent stay sent.";

/** The fixed words of the two choices. Both are equal buttons, and nothing is chosen for the user. */
export const CHOICE_LABELS = { atOnce: "Send at once", split: "Split over days" } as const;

/**
 * Whether a split plan can be started: only a steady one, which lists its pieces.
 *
 * @param split The split plan.
 */
export const canStartSplit = (split: SplitPlan): boolean => split.pace === "steady";
