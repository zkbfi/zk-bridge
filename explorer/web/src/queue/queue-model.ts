/**
 * The words of the queue surfaces. The forgery bound lets a token leave a mediator by a fixed share of its base per window
 * (docs/decisions/2026-11-25-forgery-bound-design.md); a release that is larger than the window allows waits in a
 * queue and is paid as the windows pass. Everything here is information: it describes what will happen and never decides
 * whether a user may send, deliver or pay. (Owner, 2026-11-10: "no caps in the uis".)
 */
import { cappedFromAt, nextStepOf, UNCAPPED_SHARE_BPS } from "@zkb/data";
import { approximateDuration, estimateQueueWait, type QueueWait } from "@zk-bridge/shared";
import { groupedAmountText } from "../bridge/bridge-model";
import type { ParkedRetryCheck, QueueReading } from "./queue-port";

/** A token as the sentences name it. */
export type QueueToken = { readonly symbol: string; readonly decimals: number };

/** How long a window is, in the words of a reader: "day", "6 hours", "45 minutes". */
export const windowName = (seconds: bigint): string => {
  const count = Number(seconds);
  if (count % 86_400 === 0) return count === 86_400 ? "day" : `${count / 86_400} days`;
  if (count % 3_600 === 0) return count === 3_600 ? "hour" : `${count / 3_600} hours`;
  if (count % 60 === 0) return count === 60 ? "minute" : `${count / 60} minutes`;
  return `${count} seconds`;
};

/** The share of a window as a percentage text: 1000 basis points are "10%". */
export const shareText = (shareBps: bigint): string => `${Number(shareBps) / 100}%`;

const amountOf = (value: bigint, token: QueueToken): string => `${groupedAmountText(value, token.decimals)} ${token.symbol}`;

/**
 * When `owed` is expected to be paid on a queue as read now.
 *
 * @param reading The queue of the token.
 * @param owed What is owed up to and including the release asked about.
 * @param now Unix seconds now.
 */
export const waitOf = (reading: QueueReading, owed: bigint, now: number): QueueWait =>
  estimateQueueWait({ owed, allowanceNow: reading.allowanceNow, base: reading.base, floorBps: reading.floorBps, firstRelayAt: reading.firstRelayAt, windowSeconds: reading.windowSeconds, now: BigInt(now), shrinking: !reading.isCopy });

/**
 * The expected wait as one phrase, or null when it cannot be given: "paid as soon as someone releases it", "expected in
 * about 3 days (up to about 5 days if recent deposits are still counting in)".
 *
 * @param wait The estimate.
 */
export const waitPhrase = (wait: QueueWait): string => {
  if (wait.kind === "now") return "the current window allows it now, and anyone can release it";
  if (wait.kind === "unknown") return "the bound allows nothing right now, so no time can be given";
  const usual = approximateDuration(wait.seconds);
  const latest = approximateDuration(wait.latestSeconds);
  return usual === latest ? `expected in ${usual}` : `expected in ${usual} (up to ${latest} if recent deposits are still counting in)`;
};

const dayAndMonthFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
const dayMonthAndYearFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/**
 * A Unix time as a day and month, in UTC: "14 March". The year is added when the date is not in the year of `nowSeconds`:
 * "14 January 2027".
 *
 * @param unixSeconds The moment, in Unix seconds.
 * @param nowSeconds The present moment, in Unix seconds, which says the current year.
 */
export const dateText = (unixSeconds: bigint, nowSeconds: number): string => {
  const date = new Date(Number(unixSeconds) * 1000);
  const sameYear = date.getUTCFullYear() === new Date(nowSeconds * 1000).getUTCFullYear();
  return (sameYear ? dayAndMonthFormat : dayMonthAndYearFormat).format(date);
};

/**
 * What a young token says: no limit until its count of 30 windows ends. A token never relayed has no date yet.
 *
 * @param reading The queue of the token (its first relay and window).
 * @param now Unix seconds now.
 */
export const youngSentence = (reading: Pick<QueueReading, "firstRelayAt" | "windowSeconds">, now: number): string => {
  const cappedFrom = cappedFromAt(reading);
  if (cappedFrom === null) return "No limit yet: this token has not been relayed, and its count starts with its first relay.";
  return `No limit until ${dateText(cappedFrom, now)}. From then the bridge lets out a share of the token each window.`;
};

/**
 * This token's share in a few words, for a row of Explore: "No limit until 14 January 2027" for a young token, "25% per day,
 * 24% from 14 March" for a capped one, and "No limit yet" for a token never relayed.
 *
 * @param reading The queue of the token.
 * @param now Unix seconds now.
 */
export const shareWordsOf = (reading: Pick<QueueReading, "shareBps" | "floorBps" | "firstRelayAt" | "windowSeconds">, now: number): string => {
  if (reading.shareBps !== UNCAPPED_SHARE_BPS) return shareClause(reading, now);
  const cappedFrom = cappedFromAt(reading);
  return cappedFrom === null ? "No limit yet: not relayed yet" : `No limit until ${dateText(cappedFrom, now)}`;
};

/**
 * This token's share and its next step, as a clause: "25% per day, 24% from 14 March", or "10% per day, at the floor".
 *
 * @param reading The queue of the token (a capped one).
 * @param now Unix seconds now.
 */
export const shareClause = (reading: Pick<QueueReading, "shareBps" | "floorBps" | "firstRelayAt" | "windowSeconds">, now: number): string => {
  const share = `${shareText(reading.shareBps)} per ${windowName(reading.windowSeconds)}`;
  const step = nextStepOf({ firstRelayAt: reading.firstRelayAt, at: BigInt(now), windowSeconds: reading.windowSeconds, floorBps: reading.floorBps });
  return step === null ? `${share}, at the floor` : `${share}, ${shareText(step.shareBps)} from ${dayMonthAndYearFormat.format(new Date(Number(step.at) * 1000))}`;
};

/**
 * What the bound is for a capped token, in sentences a reader can follow: the share, the next step down and its date (or
 * that the share is at the floor). A young token is described by {@link youngSentence}.
 *
 * @param reading The queue of the token.
 * @param now Unix seconds now.
 */
export const boundSentence = (reading: Pick<QueueReading, "shareBps" | "floorBps" | "firstRelayAt" | "windowSeconds">, now: number): string => {
  if (reading.shareBps === UNCAPPED_SHARE_BPS) return youngSentence(reading, now);
  const step = nextStepOf({ firstRelayAt: reading.firstRelayAt, at: BigInt(now), windowSeconds: reading.windowSeconds, floorBps: reading.floorBps });
  const next = step === null ? "This token is at the floor, so its share does not fall further." : `It falls to ${shareText(step.shareBps)} from ${dateText(step.at, now)}.`;
  return `The bridge lets out at most ${shareText(reading.shareBps)} of a token per ${windowName(reading.windowSeconds)}. ${next} A release that is larger waits in a queue and is paid as each window passes. Nothing is lost, and anyone can pay the queue.`;
};

/** The facts of the message page's line. */
export type QueuedLineFacts = {
  /** What the entry owed when it queued, and what it still waits for now (the live read, else the indexer's). */
  readonly value: bigint;
  readonly remaining: bigint;
  readonly token: QueueToken;
  /** True for a release with a call (a delivery router): its tokens arrive together when the last part is counted. */
  readonly withCall: boolean;
  /** The expected wait for what is owed up to and including this entry, or null while it is being read. */
  readonly wait: QueueWait | null;
  /** True when the entries ahead could only be bounded by the queue's total. */
  readonly bounded: boolean;
};

/**
 * The line on the message page: "Queued: 40 of 100 USDT paid, expected in about 3 days".
 *
 * @param facts The entry and its expected wait.
 */
export const queuedLine = (facts: QueuedLineFacts): string => {
  const paid = facts.value - facts.remaining;
  const head = facts.withCall ? `Queued: ${amountOf(paid, facts.token)} of ${amountOf(facts.value, facts.token)} counted` : `Queued: ${amountOf(paid, facts.token)} of ${amountOf(facts.value, facts.token)} paid`;
  const wait = facts.wait;
  // A queue too long to add up entry by entry gives an upper bound, and the line says so.
  const tail =
    wait === null
      ? ""
      : facts.bounded && wait.kind === "later"
        ? `, expected within ${approximateDuration(wait.seconds)} (the queue is too long to add up entry by entry, so this is an upper bound)`
        : `, ${waitPhrase(wait)}`;
  return `${head}${tail}.`;
};

/** What a release with a call does while queued, as a sentence. */
export const CALL_NOTE = "This transfer carries a call, so its tokens are sent together, with the call, when the last part is counted.";

/** What a parked entry says under its row. */
export const PARKED_NOTE = "The token refused this payout. It stays owed to the receiver. Anyone can try again.";

/** What a parked entry with a page that cannot list every one says. */
export const PARKED_INCOMPLETE_NOTE = "Some parked entries are older than this page can list. They are still owed, and the total above counts them.";

/**
 * Why a retry of a parked entry must not be sent, in plain words, or null when the retry would pay. Nothing is sent in
 * either case: the page shows the words instead of the review.
 *
 * @param check The simulated retry.
 */
export const parkedRetryBlockedText = (check: ParkedRetryCheck): string | null => {
  if (check.kind === "pays") return null;
  if (check.kind === "unreadable") return "The chain did not answer the check, so nothing was sent. Try again later.";
  if (check.errorName === "ReleaseRefused") return "The token still refuses this payout, so a retry would revert now. The entry stays parked and owed to the receiver. Try again later.";
  if (check.errorName === "NotParked") return "This entry is no longer parked. Nothing was sent.";
  return `A retry would revert (${check.errorName}), so nothing was sent. The entry stays parked.`;
};

/** What a finished entry says. */
export const queuedDoneLine = (value: bigint, token: QueueToken): string => `Queued, then paid in full: ${amountOf(value, token)}.`;

/** What an entry that the token refused says. */
export const queuedFailedLine = "Queued, then the release failed. This is final: the mediator did not pay the rest.";

/** What the button does and why it is there. */
export const RELEASE_NOTE = "Anyone can pay the queue, and a relayer earns no tip for it, so pressing this finishes the delivery. It pays what the current window allows, first in line first.";

/** The rows of a token's queue view. */
export type QueueView = {
  readonly entries: string;
  readonly total: string;
  readonly head: string;
  readonly allowance: string;
  readonly clearance: string;
};

/**
 * The per-token view of Explore: how many entries wait, what they owe, where the first one is, what the window still
 * allows, and when the whole queue is expected to be clear.
 *
 * @param reading The queue of the token.
 * @param token Its symbol and decimals.
 * @param now Unix seconds now.
 */
export const queueView = (reading: QueueReading, token: QueueToken, now: number): QueueView => ({
  entries: reading.length.toString(),
  total: amountOf(reading.total, token),
  head: reading.length === 0n ? "—" : `place ${reading.head.toString()}`,
  allowance: amountOf(reading.allowanceNow, token),
  clearance: reading.length === 0n ? "nothing waits" : waitPhrase(waitOf(reading, reading.total, now)),
});
