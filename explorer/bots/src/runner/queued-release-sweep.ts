import { encodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import { tokenMediatorAbi } from "@zk-bridge/shared";
import { sendTerms, worstCaseCostWei, type ReceiptSummary, type TransactionPort } from "../chain/transactions.ts";
import type { IndexerClient } from "../indexer/client.ts";
import type { Logger } from "../logging/logger.ts";
import type { StateStore } from "../runtime/state-file.ts";
import { unpaidSpentWei, withUnpaidSpend } from "./unpaid-spend.ts";
import type { SerialQueue } from "./serial-queue.ts";
import {
  decideQueuedRelease,
  isWithinGasCap,
  nextSmallerEntryCount,
  queuedReleaseKey,
  queuedReleaseSettled,
  windowIndexOf,
  type QueueSnapshot,
} from "./queued-release.ts";
import type { QueuedReleaseRecord, RunnerState } from "./state.ts";

/** Why the sweep does not call a queue. A skip is not an error: it is the rule that held the call back. */
export type QueuedReleaseSkipReason =
  | "no-queue"
  | "no-allowance"
  | "already-paid-this-window"
  | "estimate-reverted"
  | "gas-over-cap"
  | "unpaid-spend-cap"
  | "parked-not-payable";

/** The outcome of paying one queue or one parked entry. */
type PayOutcome = { readonly kind: "called" } | { readonly kind: "skipped"; readonly reason: QueuedReleaseSkipReason } | { readonly kind: "failed" };

/** The summary while a sweep runs. */
interface MutableSummary {
  calls: number;
  skipped: Partial<Record<QueuedReleaseSkipReason, number>>;
  failed: number;
}

/** What one sweep did: the calls it sent, and the queues it skipped (by reason). */
export interface QueuedReleaseSweepSummary {
  readonly calls: number;
  readonly skipped: Readonly<Partial<Record<QueuedReleaseSkipReason, number>>>;
  readonly failed: number;
}

/**
 * Everything the sweep needs for one destination chain. The sweep pays the queues of the destination mediator. It reads
 * the chain, sends with the runner's signer, and keeps its record and spend in the state file.
 */
export interface QueuedReleaseSweepDependencies {
  /** `runner.queuedReleases.enabled` of the configuration. When false, the sweep reads nothing and sends nothing. */
  readonly enabled: boolean;
  readonly chainId: number;
  /** The token mediator of the destination chain. */
  readonly mediator: Address;
  /** Reads the mediator and the latest block. */
  readonly client: Pick<PublicClient, "readContract" | "getBlock">;
  /** The port of the destination chain: simulation, fee quote and send. */
  readonly chain: TransactionPort;
  /** Lists the queues that the indexer knows (the tokens of the waiting entries). The chain then confirms each one. */
  readonly indexer: Pick<IndexerClient, "listQueuedReleases">;
  readonly state: StateStore<RunnerState>;
  /** The queue of the runner's transactions on the chain, so that no send races another for a nonce. */
  readonly queue: SerialQueue;
  readonly now: () => number;
  /** `runner.queuedReleases.maximumEntriesPerCall`. */
  readonly maximumEntriesPerCall: number;
  /** The gas cap of one call on this chain (`gasCapOf`). */
  readonly maximumGasPerCall: bigint;
  /** The daily cap of unpaid spend on this chain (`runnerUnpaidSpendCapWei`). A call is an unpaid spend: it pays no tip. Null sends nothing. */
  readonly unpaidSpendCapWei: bigint | null;
  readonly logger: Logger;
}

/** The sweep: one pass over the queues of the destination mediator. */
export interface QueuedReleaseSweep {
  sweep(): Promise<QueuedReleaseSweepSummary>;
}

/** The text of the entry-count-dependent call: `releaseQueued(token, maxEntries)`. */
function releaseCallData(token: Address, maxEntries: bigint): Hex {
  return encodeFunctionData({ abi: tokenMediatorAbi, functionName: "releaseQueued", args: [token, maxEntries] });
}

/**
 * Writes one call into the state: its record on the queue and its cost as unpaid spend. A pure function of the state.
 *
 * @param input.spend The wei the call cost (the receipt cost, or the worst case when the send threw), with its id.
 */
export function withQueuedRelease(
  state: RunnerState,
  input: { readonly key: string; readonly record: QueuedReleaseRecord; readonly spend: { readonly id: string; readonly wei: bigint }; readonly now: number },
): RunnerState {
  const withRecord: RunnerState = { ...state, queuedReleases: { ...state.queuedReleases, [input.key]: input.record } };
  return withUnpaidSpend(withRecord, { id: input.spend.id, atMilliseconds: input.now, wei: input.spend.wei.toString() }, input.now);
}

/** Unique tokens of the indexer's listing, lower-cased, in the order the indexer gave them. */
function tokensOf(items: ReadonlyArray<{ readonly token: { readonly address: string } | null }>): Address[] {
  const seen = new Set<string>();
  const tokens: Address[] = [];
  for (const item of items) {
    if (item.token === null) continue;
    const address = item.token.address.toLowerCase();
    if (seen.has(address)) continue;
    seen.add(address);
    tokens.push(address as Address);
  }
  return tokens;
}

/**
 * The queue indexes of the parked entries, grouped by the lower-case token address, in the order the indexer gave them.
 * An item without a queue index (an indexer that predates the field) is left out.
 */
function parkedIndexesOf(items: ReadonlyArray<{ readonly token: { readonly address: string } | null; readonly queueIndex?: number }>): Map<Address, bigint[]> {
  const indexesByToken = new Map<Address, bigint[]>();
  for (const item of items) {
    if (item.token === null || item.queueIndex === undefined) continue;
    const address = item.token.address.toLowerCase() as Address;
    indexesByToken.set(address, [...(indexesByToken.get(address) ?? []), BigInt(item.queueIndex)]);
  }
  return indexesByToken;
}

/** Builds the sweep of one destination mediator. */
export function createQueuedReleaseSweep(dependencies: QueuedReleaseSweepDependencies): QueuedReleaseSweep {
  const { chain, client, mediator, chainId, logger } = dependencies;

  async function readQueue(token: Address): Promise<Pick<QueueSnapshot, "queueLength" | "queueHead">> {
    const [queueLength, queueHead] = await Promise.all([
      client.readContract({ address: mediator, abi: tokenMediatorAbi, functionName: "queueLength", args: [token] }) as Promise<bigint>,
      client.readContract({ address: mediator, abi: tokenMediatorAbi, functionName: "queueHead", args: [token] }) as Promise<bigint>,
    ]);
    return { queueLength, queueHead };
  }

  async function readSnapshot(token: Address, windowIndex: bigint): Promise<QueueSnapshot> {
    const [queue, allowanceRemaining] = await Promise.all([
      readQueue(token),
      client.readContract({ address: mediator, abi: tokenMediatorAbi, functionName: "allowanceRemaining", args: [token] }) as Promise<bigint>,
    ]);
    return { ...queue, allowanceRemaining, windowIndex };
  }

  /**
   * The entry count of the call, with its estimate. A call that reverts is skipped; a call above the gas cap pays half
   * as many entries, until one entry is still above it.
   */
  async function chooseCall(token: Address, maxEntries: bigint): Promise<{ readonly kind: "call"; readonly maxEntries: bigint; readonly gas: bigint } | { readonly kind: "skip"; readonly reason: QueuedReleaseSkipReason; readonly detail: string }> {
    let entries: bigint | null = maxEntries;
    let lastDetail = "";
    while (entries !== null) {
      const simulation = await chain.simulate({ to: mediator, data: releaseCallData(token, entries) });
      if (!simulation.ok) return { kind: "skip", reason: "estimate-reverted", detail: simulation.reason };
      if (isWithinGasCap({ gas: simulation.gas, cap: dependencies.maximumGasPerCall })) return { kind: "call", maxEntries: entries, gas: simulation.gas };
      lastDetail = `${simulation.gas.toString()} gas for ${entries.toString()} entries, the cap is ${dependencies.maximumGasPerCall.toString()}`;
      entries = nextSmallerEntryCount(entries);
    }
    return { kind: "skip", reason: "gas-over-cap", detail: lastDetail };
  }

  /** Reads the queue after the send. A failed read counts as not settled: the call then blocks a second call in the window. */
  async function readAfter(token: Address): Promise<Pick<QueueSnapshot, "queueLength" | "queueHead"> | null> {
    try {
      return await readQueue(token);
    } catch (error) {
      logger.warn("queued_release_readback_failed", { chainId, queueToken: token, error });
      return null;
    }
  }

  /** Pays one queue, or returns the reason it did not. */
  async function payQueue(token: Address, windowIndex: bigint): Promise<{ readonly kind: "called" } | { readonly kind: "skipped"; readonly reason: QueuedReleaseSkipReason }> {
    const key = queuedReleaseKey({ chainId, token });
    const snapshot = await readSnapshot(token, windowIndex);
    const record = (await dependencies.state.load()).queuedReleases[key] ?? null;
    const decision = decideQueuedRelease({ snapshot, record, maximumEntriesPerCall: dependencies.maximumEntriesPerCall });
    if (decision.kind === "skip") return { kind: "skipped", reason: decision.reason };

    const choice = await chooseCall(token, decision.maxEntries);
    if (choice.kind === "skip") {
      logger.info("queued_release_skipped", { chainId, queueToken: token, reason: choice.reason, detail: choice.detail });
      return { kind: "skipped", reason: choice.reason };
    }

    const terms = sendTerms(await chain.feeQuote(), choice.gas);
    const worstCase = worstCaseCostWei(terms);
    const cap = dependencies.unpaidSpendCapWei;
    if (cap === null || unpaidSpentWei(await dependencies.state.load(), dependencies.now()) + worstCase > cap) {
      logger.info("queued_release_skipped", { chainId, queueToken: token, reason: "unpaid-spend-cap", worstCaseWei: worstCase, capWei: cap });
      return { kind: "skipped", reason: "unpaid-spend-cap" };
    }

    const data = releaseCallData(token, choice.maxEntries);
    let receipt: ReceiptSummary;
    try {
      receipt = await dependencies.queue.run(() => chain.send({ to: mediator, data, ...terms }));
    } catch (error) {
      // The send may have left the signer. Charge the worst case, so the cap never undercounts a call that went out.
      const now = dependencies.now();
      await dependencies.state.update((current) =>
        withQueuedRelease(current, { key, record: { windowIndex: windowIndex.toString(), stoppedAtLimit: false }, spend: { id: `queued-release:unsettled:${key}:${now}`, wei: worstCase }, now }),
      );
      throw error;
    }

    const after = await readAfter(token);
    const settled = receipt.success && after !== null && queuedReleaseSettled({ headBefore: snapshot.queueHead, headAfter: after.queueHead, maxEntries: choice.maxEntries, queueLengthAfter: after.queueLength });
    const costWei = receipt.gasUsed * receipt.effectiveGasPrice;
    const now = dependencies.now();
    await dependencies.state.update((current) =>
      withQueuedRelease(current, {
        key,
        record: { windowIndex: windowIndex.toString(), stoppedAtLimit: settled },
        spend: { id: receipt.hash, wei: costWei },
        now,
      }),
    );
    const logFields = {
      chainId,
      queueToken: token,
      transactionHash: receipt.hash,
      maxEntries: choice.maxEntries,
      gasUsed: receipt.gasUsed,
      costWei,
      headBefore: snapshot.queueHead,
      headAfter: after?.queueHead ?? null,
      stoppedAtLimit: settled,
    };
    if (!receipt.success) {
      logger.warn("queued_release_reverted", logFields);
      return { kind: "called" };
    }
    logger.info("queued_release_sent", logFields);
    return { kind: "called" };
  }

  /** Reads what a token's parked entries still owe. A mediator without the view (an older deployment) owes nothing parked. */
  async function readParkedTotal(token: Address): Promise<bigint> {
    try {
      return (await client.readContract({ address: mediator, abi: tokenMediatorAbi, functionName: "parkedTotal", args: [token] })) as bigint;
    } catch (error) {
      logger.debug("parked_total_unreadable", { chainId, queueToken: token, error });
      return 0n;
    }
  }

  /** Charges a send to the unpaid spend of the rolling day. */
  async function chargeUnpaid(id: string, wei: bigint): Promise<void> {
    const now = dependencies.now();
    await dependencies.state.update((current) => withUnpaidSpend(current, { id, atMilliseconds: now, wei: wei.toString() }, now));
  }

  /**
   * Retries one parked entry with `releaseParked`. It sends only a call that simulates, so a refusal that still holds costs
   * no gas. The call obeys the same gas cap and unpaid spend cap as `releaseQueued`.
   */
  async function payParked(token: Address, queueIndex: bigint): Promise<PayOutcome> {
    const key = queuedReleaseKey({ chainId, token });
    const data = encodeFunctionData({ abi: tokenMediatorAbi, functionName: "releaseParked", args: [token, queueIndex] });
    const simulation = await chain.simulate({ to: mediator, data });
    if (!simulation.ok) {
      logger.debug("parked_release_idle", { chainId, queueToken: token, queueIndex, detail: simulation.reason });
      return { kind: "skipped", reason: "parked-not-payable" };
    }
    if (!isWithinGasCap({ gas: simulation.gas, cap: dependencies.maximumGasPerCall })) return { kind: "skipped", reason: "gas-over-cap" };
    const terms = sendTerms(await chain.feeQuote(), simulation.gas);
    const worstCase = worstCaseCostWei(terms);
    const cap = dependencies.unpaidSpendCapWei;
    if (cap === null || unpaidSpentWei(await dependencies.state.load(), dependencies.now()) + worstCase > cap) return { kind: "skipped", reason: "unpaid-spend-cap" };

    let receipt: ReceiptSummary;
    try {
      receipt = await dependencies.queue.run(() => chain.send({ to: mediator, data, ...terms }));
    } catch (error) {
      // The send may have left the signer. Charge the worst case, so the cap never undercounts a call that went out.
      await chargeUnpaid(`queued-release:parked-unsettled:${key}:${queueIndex.toString()}:${dependencies.now()}`, worstCase);
      throw error;
    }
    const costWei = receipt.gasUsed * receipt.effectiveGasPrice;
    await chargeUnpaid(receipt.hash, costWei);
    const logFields = { chainId, queueToken: token, queueIndex, transactionHash: receipt.hash, gasUsed: receipt.gasUsed, costWei };
    if (!receipt.success) {
      logger.warn("parked_release_reverted", logFields);
      return { kind: "called" };
    }
    logger.info("parked_release_paid", logFields);
    return { kind: "called" };
  }

  /** Adds one outcome of a pass to the summary. */
  function tally(summary: MutableSummary, outcome: PayOutcome): void {
    if (outcome.kind === "called") {
      summary.calls += 1;
    } else if (outcome.kind === "failed") {
      summary.failed += 1;
    } else {
      summary.skipped[outcome.reason] = (summary.skipped[outcome.reason] ?? 0) + 1;
    }
  }

  /** The pass over the waiting entries: the queues that the indexer lists as open. */
  async function sweepOpen(summary: MutableSummary): Promise<void> {
    const listing = await dependencies.indexer.listQueuedReleases(chainId).then(
      (value) => value,
      (error: unknown) => {
        logger.warn("queued_release_listing_failed", { chainId, error });
        return null;
      },
    );
    if (listing === null) {
      summary.failed += 1;
      return;
    }
    const tokens = tokensOf(listing.items);
    if (tokens.length === 0) return;

    const windowSeconds = (await client.readContract({ address: mediator, abi: tokenMediatorAbi, functionName: "boundWindowSeconds" })) as bigint;
    const block = await client.getBlock({ blockTag: "latest" });
    const windowIndex = windowIndexOf({ timestamp: block.timestamp, windowSeconds });

    for (const token of tokens) {
      const outcome = await payQueue(token, windowIndex).then(
        (value) => value,
        (error: unknown) => {
          logger.error("queued_release_failed", { chainId, queueToken: token, error });
          return { kind: "failed" as const };
        },
      );
      if (outcome.kind === "skipped") logger.debug("queued_release_idle", { chainId, queueToken: token, reason: outcome.reason });
      tally(summary, outcome);
    }
  }

  /** The pass over the parked entries: each token whose `parkedTotal` is above zero, one retry per parked entry. */
  async function sweepParked(summary: MutableSummary): Promise<void> {
    const listing = await dependencies.indexer.listQueuedReleases(chainId, "parked").then(
      (value) => value,
      (error: unknown) => {
        logger.warn("parked_release_listing_failed", { chainId, error });
        return null;
      },
    );
    if (listing === null) {
      summary.failed += 1;
      return;
    }
    for (const [token, queueIndexes] of parkedIndexesOf(listing.items)) {
      if ((await readParkedTotal(token)) === 0n) continue;
      for (const queueIndex of queueIndexes) {
        const outcome = await payParked(token, queueIndex).then(
          (value) => value,
          (error: unknown) => {
            logger.error("parked_release_failed", { chainId, queueToken: token, queueIndex, error });
            return { kind: "failed" as const };
          },
        );
        tally(summary, outcome);
      }
    }
  }

  return {
    async sweep() {
      const summary: MutableSummary = { calls: 0, skipped: {}, failed: 0 };
      if (!dependencies.enabled) return summary;
      await sweepOpen(summary);
      await sweepParked(summary);
      return summary;
    },
  };
}
