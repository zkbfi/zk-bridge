/**
 * The decisions of the queued-release sweep. A queued release is a payout that the forgery bound held back: the mediator
 * on the destination chain pays it, from the allowance of the current window, when anyone calls `releaseQueued`. The
 * runner makes that call for its destination, so that users need not press a button. Nothing here reads a chain or sends
 * a transaction: these are the rules that the sweep applies to what it reads.
 */

import type { QueuedReleaseRecord } from "./state.ts";

/** What the chain said about one queue, read at one block. */
export interface QueueSnapshot {
  /** The number of entries that still wait (`queueLength`). */
  readonly queueLength: bigint;
  /** The place of the first waiting entry (`queueHead`). It grows by one each time an entry leaves the queue. */
  readonly queueHead: bigint;
  /** What the current window still allows to release of the token (`allowanceRemaining`). */
  readonly allowanceRemaining: bigint;
  /** The window that the block of the read belongs to (see {@link windowIndexOf}). */
  readonly windowIndex: bigint;
}

/** Why the sweep does not call a queue now. */
export type QueuedReleaseSkip = "no-queue" | "no-allowance" | "already-paid-this-window";

/** The sweep's decision on one queue: skip it for a reason, or call `releaseQueued` with this many entries. */
export type QueuedReleaseDecision = { readonly kind: "skip"; readonly reason: QueuedReleaseSkip } | { readonly kind: "call"; readonly maxEntries: bigint };

/** The gas cap of a `releaseQueued` call on a chain when the configuration names none for it. */
export const DEFAULT_QUEUED_RELEASE_GAS_CAP = 6_000_000n;

/**
 * Decides whether the sweep calls `releaseQueued` on a queue now.
 *
 * It calls only when the call would pay something: entries wait and the window allows a release of the token. Within
 * one window it calls once per queue, unless the last call stopped at its entry limit. A window that rolled over since
 * the last call allows a new call at once.
 *
 * @param input.snapshot The queue as the chain reads it now.
 * @param input.record The last call on this queue, or null when the runner never made one.
 * @param input.maximumEntriesPerCall The most entries that one call pays (the runner's setting).
 */
export function decideQueuedRelease(input: {
  readonly snapshot: QueueSnapshot;
  readonly record: QueuedReleaseRecord | null;
  readonly maximumEntriesPerCall: number;
}): QueuedReleaseDecision {
  const { snapshot, record } = input;
  if (snapshot.queueLength === 0n) return { kind: "skip", reason: "no-queue" };
  if (snapshot.allowanceRemaining === 0n) return { kind: "skip", reason: "no-allowance" };
  const sameWindow = record !== null && record.windowIndex === snapshot.windowIndex.toString();
  if (sameWindow && !record.stoppedAtLimit) return { kind: "skip", reason: "already-paid-this-window" };
  const limit = BigInt(input.maximumEntriesPerCall);
  return { kind: "call", maxEntries: snapshot.queueLength < limit ? snapshot.queueLength : limit };
}

/**
 * Whether a call paid as many entries as it asked for and entries still wait: the head moved by `maxEntries` and the queue
 * is not empty. Such a call stopped because of its entry limit, not because the window could not pay the next entry.
 *
 * @param input.headBefore The head before the call.
 * @param input.headAfter The head after the call.
 * @param input.maxEntries The entry count the call asked for.
 * @param input.queueLengthAfter The entries that still wait after the call.
 */
export function queuedReleaseSettled(input: { readonly headBefore: bigint; readonly headAfter: bigint; readonly maxEntries: bigint; readonly queueLengthAfter: bigint }): boolean {
  return input.headAfter - input.headBefore === input.maxEntries && input.queueLengthAfter > 0n;
}

/**
 * The window of a block: its timestamp over the window length, so it changes exactly at each window boundary.
 *
 * @throws RangeError when the window length is zero.
 */
export function windowIndexOf(input: { readonly timestamp: bigint; readonly windowSeconds: bigint }): bigint {
  if (input.windowSeconds <= 0n) throw new RangeError("the bound window must be longer than zero seconds");
  return input.timestamp / input.windowSeconds;
}

/**
 * The gas cap of a call on a chain: the configured cap of that chain, else the default.
 *
 * @param capsByChainId The `maximumGasPerCall` setting: gas by chain id as text.
 */
export function gasCapOf(capsByChainId: Readonly<Record<string, number>>, chainId: number): bigint {
  const configured = capsByChainId[String(chainId)];
  return configured === undefined ? DEFAULT_QUEUED_RELEASE_GAS_CAP : BigInt(configured);
}

/** Whether an estimated gas amount fits the cap. A call exactly at the cap fits. */
export function isWithinGasCap(input: { readonly gas: bigint; readonly cap: bigint }): boolean {
  return input.gas <= input.cap;
}

/**
 * The next entry count to try when a call is too expensive: half of the count, at least one. Returns null when the count
 * is already one, so the sweep gives up on the queue.
 */
export function nextSmallerEntryCount(entries: bigint): bigint | null {
  if (entries <= 1n) return null;
  return entries / 2n;
}

/** The key of one queue in the state file: the chain and the lower-case token address. */
export function queuedReleaseKey(input: { readonly chainId: number; readonly token: string }): string {
  return `${input.chainId}:${input.token.toLowerCase()}`;
}
