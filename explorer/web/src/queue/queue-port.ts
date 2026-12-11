/**
 * What the queue surfaces read from the chain: the state of the queue of one token on its mediator, and the place of one
 * entry in it. The forgery bound (docs/decisions/2026-11-25-forgery-bound-design.md) holds a release that is
 * larger than the window allows in a queue; these reads say how long it waits. They are information only. A mediator that
 * was deployed without the bound has none of these views, and every read then answers null, so the page shows nothing.
 */
import { erc20Abi, zeroAddress, type Abi, type Address, type Hex } from "viem";
import { decodeRevert, tokenMediatorAbi } from "@zk-bridge/shared";
import type { ConnectionRuntime } from "@terminal/data/connection-runtime";
import type { PairConfig } from "@terminal/model/types";

/** The state of the queue of one token on the destination mediator. Amounts are base units of the token. */
export type QueueReading = {
  readonly chainId: number;
  readonly token: Address;
  /** `queueLength`: the entries that wait. */
  readonly length: bigint;
  /** `queueHead`: the place of the first one. */
  readonly head: bigint;
  /** `queuedTotal`: what the queue owes. */
  readonly total: bigint;
  /** `allowanceRemaining`: what the current window still lets out before a release queues. */
  readonly allowanceNow: bigint;
  /** `mediatorBalance` of a native token, `totalSupply` of a bridged copy: the base the window's share is taken from. */
  readonly base: bigint;
  /** True for a bridged copy: its base is not lowered by a release. */
  readonly isCopy: boolean;
  /** `currentShareBps(token)`: the token's share now, in basis points. Zero means uncapped (a young token). */
  readonly shareBps: bigint;
  /** `boundShareBps()`: the mediator's floor under every capped phase of the schedule. */
  readonly floorBps: bigint;
  /** `firstRelayAt(token)` in Unix seconds, zero when never relayed: the schedule counts the token's age from it. */
  readonly firstRelayAt: bigint;
  /** `boundWindowSeconds`. */
  readonly windowSeconds: bigint;
};

/** One entry of a queue, and what the queue owes up to and including it. */
export type EntryReading = {
  /** The entry as `queuedReleaseAt` shows it: null once it left the queue (paid, or ended). */
  readonly entry: { readonly recipient: Address; readonly withCall: boolean; readonly value: bigint; readonly remaining: bigint } | null;
  /** What the entries from the head up to and including this one still wait for. */
  readonly owed: bigint;
  /** False when the queue is too long to add up entry by entry: `owed` is then the whole queue's total, an upper bound. */
  readonly exact: boolean;
};

/**
 * One parked entry: a queued part that the token refused when its turn came. It left the line, keeps its place, and stays
 * owed to its recipient. Anyone may retry it with `releaseParked`.
 */
export type ParkedEntryReading = {
  /** The place of the entry in the queue, which is its index for `releaseParked`. */
  readonly queueIndex: bigint;
  readonly recipient: Address;
  readonly withCall: boolean;
  /** The whole value of the entry. */
  readonly value: bigint;
  /** What the entry still waits for. */
  readonly remaining: bigint;
};

/** The parked entries of one token. `complete` is false when the scan stopped before the entries that `total` counts were all found. */
export type ParkedReading = {
  /** `parkedTotal`: what the parked entries owe. Zero on a mediator without parked entries (or without the view). */
  readonly total: bigint;
  readonly entries: readonly ParkedEntryReading[];
  readonly complete: boolean;
};

/**
 * What a simulated `releaseParked` says. `pays`: the retry would pay now. `refused`: the chain reverted with a named error
 * (`ReleaseRefused` while the token still refuses). `unreadable`: the chain did not answer, or the revert had no name.
 */
export type ParkedRetryCheck = { readonly kind: "pays" } | { readonly kind: "refused"; readonly errorName: string } | { readonly kind: "unreadable" };

/** The reads of the queue surfaces. */
export type QueuePort = {
  /** The queue of a token, or null when the mediator has no bound (an older deployment) or cannot be read. */
  reading(chainId: number, token: Address): Promise<QueueReading | null>;
  /** The place of one entry of a token's queue, or null when it cannot be read. */
  entry(chainId: number, token: Address, queueIndex: bigint): Promise<EntryReading | null>;
  /** `parkedTotal(token)`: what the parked entries owe. Zero when the chain cannot be read, or on an older mediator without the view. */
  parkedTotal(chainId: number, token: Address): Promise<bigint>;
  /** Confirms one place with `parkedReleaseAt`: the entry when it is parked now, or null when it was paid, is not parked, or cannot be read. */
  parkedEntry(chainId: number, token: Address, queueIndex: bigint): Promise<ParkedEntryReading | null>;
  /** The parked entries of a token by scanning the places near the line, or null when the chain cannot be read. The fallback when the indexer is unreachable. */
  parked(chainId: number, token: Address): Promise<ParkedReading | null>;
  /** Simulates `releaseParked` for one entry, so a page can show the reason before anything is sent. */
  checkParkedRetry(chainId: number, token: Address, queueIndex: bigint): Promise<ParkedRetryCheck>;
};

/** The sample page and a page without chain access: nothing is read. */
export const fixtureQueuePort: QueuePort = {
  reading: async () => null,
  entry: async () => null,
  parkedTotal: async () => 0n,
  parkedEntry: async () => null,
  parked: async () => null,
  checkParkedRetry: async () => ({ kind: "unreadable" }),
};

/** The most entries that are read one by one to add up what stands ahead. A longer queue uses its total. */
export const MAXIMUM_ENTRIES_READ = 25;

/**
 * The most places that are scanned for parked entries, counting down from the end of the line. The mediator has no view of
 * the parked places, so a long history can leave some entries unlisted; `complete` then says so.
 */
export const MAXIMUM_PARKED_SCAN = 100;

/** Places read at once while scanning for parked entries. */
const PARKED_SCAN_CHUNK = 10;

type ContractReader = { readContract(parameters: { abi: Abi; address: Address; functionName: string; args?: readonly unknown[] }): Promise<unknown> };
type ContractSimulator = { simulateContract(parameters: { abi: Abi; address: Address; functionName: string; args?: readonly unknown[] }): Promise<unknown> };

/**
 * The queue port of a live page.
 *
 * @param input.pair The pair, for the mediator of each chain.
 * @param input.connection The live connections: the flow clients that read.
 */
export const createQueuePort = (input: { readonly pair: PairConfig; readonly connection: ConnectionRuntime }): QueuePort => {
  const mediatorOf = (chainId: number): Address => {
    const chain = [input.pair.first, input.pair.second].find((candidate) => candidate.chainId === chainId);
    if (chain === undefined) throw new Error(`Chain ${chainId} is not in the pair.`);
    return chain.contracts.tokenMediator;
  };
  const call = (chainId: number, address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<unknown> =>
    (input.connection.chainAccess.flowClient(chainId) as unknown as ContractReader).readContract({ abi, address, functionName, args });
  const mediatorCall = (chainId: number, functionName: string, args: readonly unknown[] = []): Promise<unknown> =>
    call(chainId, mediatorOf(chainId), tokenMediatorAbi as Abi, functionName, args);

  const readParkedAt = async (chainId: number, token: Address, queueIndex: bigint): Promise<ParkedEntryReading | null> => {
    const [recipient, withCall, value, remaining] = (await mediatorCall(chainId, "parkedReleaseAt", [token, queueIndex])) as [Address, boolean, bigint, bigint, Hex, bigint];
    return recipient === zeroAddress ? null : { queueIndex, recipient, withCall, value, remaining };
  };
  // A mediator without parked entries has no `parkedTotal` view: it reverts, and that reads as none parked.
  const parkedTotalOf = async (chainId: number, token: Address): Promise<bigint> => mediatorCall(chainId, "parkedTotal", [token]).then(
    (total) => total as bigint,
    () => 0n,
  );

  return {
    parkedTotal: parkedTotalOf,
    parkedEntry: async (chainId, token, queueIndex) => {
      try {
        return await readParkedAt(chainId, token, queueIndex);
      } catch {
        return null;
      }
    },
    parked: async (chainId, token) => {
      try {
        const total = await parkedTotalOf(chainId, token);
        if (total === 0n) return { total, entries: [], complete: true };
        const [head, length] = (await Promise.all([mediatorCall(chainId, "queueHead", [token]), mediatorCall(chainId, "queueLength", [token])])) as [bigint, bigint];
        // A parked entry left the line below the head, or sits inside the line, so the places read run from
        // MAXIMUM_PARKED_SCAN below the head to MAXIMUM_PARKED_SCAN past the end of the line. Reading stops once the total is found.
        const lowest = head > BigInt(MAXIMUM_PARKED_SCAN) ? head - BigInt(MAXIMUM_PARKED_SCAN) : 0n;
        const highest = head + length + BigInt(MAXIMUM_PARKED_SCAN);
        const entries: ParkedEntryReading[] = [];
        let owed = 0n;
        for (let place = lowest; place < highest && owed < total; place += BigInt(PARKED_SCAN_CHUNK)) {
          const places = Array.from({ length: PARKED_SCAN_CHUNK }, (_, offset) => place + BigInt(offset)).filter((item) => item < highest);
          const found = await Promise.all(places.map((item) => readParkedAt(chainId, token, item)));
          for (const entry of found) if (entry !== null) entries.push(entry);
          owed = entries.reduce((sum, entry) => sum + entry.remaining, 0n);
        }
        return { total, entries, complete: owed >= total };
      } catch {
        return null;
      }
    },
    checkParkedRetry: async (chainId, token, queueIndex) => {
      try {
        await (input.connection.chainAccess.flowClient(chainId) as unknown as ContractSimulator).simulateContract({ abi: tokenMediatorAbi as Abi, address: mediatorOf(chainId), functionName: "releaseParked", args: [token, queueIndex] });
        return { kind: "pays" };
      } catch (error) {
        const name = decodeRevert(error)?.name;
        return name === undefined ? { kind: "unreadable" } : { kind: "refused", errorName: name };
      }
    },
    reading: async (chainId, token) => {
      try {
        const [length, head, total, allowanceNow, shareBps, floorBps, firstRelayAt, windowSeconds, native] = (await Promise.all([
          mediatorCall(chainId, "queueLength", [token]),
          mediatorCall(chainId, "queueHead", [token]),
          mediatorCall(chainId, "queuedTotal", [token]),
          mediatorCall(chainId, "allowanceRemaining", [token]),
          mediatorCall(chainId, "currentShareBps", [token]),
          mediatorCall(chainId, "boundShareBps"),
          mediatorCall(chainId, "firstRelayAt", [token]),
          mediatorCall(chainId, "boundWindowSeconds"),
          mediatorCall(chainId, "nativeTokenAddress", [token]),
        ])) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, Address];
        const isCopy = native !== zeroAddress;
        const base = (await (isCopy ? call(chainId, token, erc20Abi as Abi, "totalSupply") : mediatorCall(chainId, "mediatorBalance", [token]))) as bigint;
        return { chainId, token, length, head, total, allowanceNow, base, isCopy, shareBps, floorBps, firstRelayAt, windowSeconds };
      } catch {
        return null;
      }
    },
    entry: async (chainId, token, queueIndex) => {
      try {
        const [head, total] = (await Promise.all([mediatorCall(chainId, "queueHead", [token]), mediatorCall(chainId, "queuedTotal", [token])])) as [bigint, bigint];
        const read = async (index: bigint) => {
          const [recipient, withCall, value, remaining] = (await mediatorCall(chainId, "queuedReleaseAt", [token, index])) as [Address, boolean, bigint, bigint];
          return recipient === zeroAddress ? null : { recipient, withCall, value, remaining };
        };
        const own = await read(queueIndex);
        // An entry that left the queue reads as all zero: nothing stands ahead of it.
        if (own === null) return { entry: null, owed: 0n, exact: true };
        if (queueIndex - head >= BigInt(MAXIMUM_ENTRIES_READ)) return { entry: own, owed: total, exact: false };
        const ahead = await Promise.all(Array.from({ length: Number(queueIndex - head) }, (_, offset) => read(head + BigInt(offset))));
        return { entry: own, owed: ahead.reduce((sum, item) => sum + (item?.remaining ?? 0n), own.remaining), exact: true };
      } catch {
        return null;
      }
    },
  };
};
