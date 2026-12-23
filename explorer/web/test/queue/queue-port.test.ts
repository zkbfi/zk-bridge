import { zeroAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_PAIR } from "@terminal/data/fixtures";
import type { ConnectionRuntime } from "@terminal/data/connection-runtime";
import { createQueuePort, fixtureQueuePort, MAXIMUM_ENTRIES_READ } from "../../src/queue/queue-port";

const token = "0x00000000000000000000000000000000000000aa";
const recipient = "0x00000000000000000000000000000000000000bb";
const chainId = FIXTURE_PAIR.second.chainId;

type Call = { readonly address: string; readonly functionName: string; readonly args: readonly unknown[] };
type Entry = readonly [string, boolean, bigint, bigint, string, bigint];

/** A port over a fake chain: the answers of each view, and the queue entries by place. */
const portOf = (facts: { readonly native?: string; readonly head?: bigint; readonly total?: bigint; readonly entries?: Record<string, Entry>; readonly fail?: string }) => {
  const calls: Call[] = [];
  const readContract = vi.fn(async (call: Call) => {
    calls.push(call);
    if (facts.fail === call.functionName) throw new Error("execution reverted");
    const answers: Record<string, unknown> = {
      queueLength: 3n,
      queueHead: facts.head ?? 4n,
      queuedTotal: facts.total ?? 900n,
      allowanceRemaining: 50n,
      currentShareBps: 1_000n,
      firstRelayAt: 1n,
      boundShareBps: 1_000n,
      boundWindowSeconds: 86_400n,
      nativeTokenAddress: facts.native ?? zeroAddress,
      mediatorBalance: 5_000n,
      totalSupply: 7_000n,
    };
    if (call.functionName === "queuedReleaseAt") return facts.entries?.[String(call.args[1])] ?? [zeroAddress, false, 0n, 0n, "0x", 0n];
    return answers[call.functionName];
  });
  const connection = { chainAccess: { flowClient: () => ({ readContract }) } } as unknown as ConnectionRuntime;
  return { port: createQueuePort({ pair: FIXTURE_PAIR, connection }), calls };
};

describe("the sample page", () => {
  it("reads nothing", async () => {
    expect(await fixtureQueuePort.reading(1, token)).toBeNull();
    expect(await fixtureQueuePort.entry(1, token, 0n)).toBeNull();
    expect(await fixtureQueuePort.parkedTotal(1, token)).toBe(0n);
    expect(await fixtureQueuePort.parkedEntry(1, token, 0n)).toBeNull();
    expect(await fixtureQueuePort.parked(1, token)).toBeNull();
    expect(await fixtureQueuePort.checkParkedRetry(1, token, 0n)).toEqual({ kind: "unreadable" });
  });
});

describe("the reading of a queue", () => {
  it("reads the views of the mediator of the chain, and the base of a native token from its balance", async () => {
    const { port, calls } = portOf({});
    expect(await port.reading(chainId, token)).toEqual({ chainId, token, length: 3n, head: 4n, total: 900n, allowanceNow: 50n, base: 5_000n, isCopy: false, shareBps: 1_000n, floorBps: 1_000n, firstRelayAt: 1n, windowSeconds: 86_400n });
    expect(calls.find((call) => call.functionName === "queueLength")?.address).toBe(FIXTURE_PAIR.second.contracts.tokenMediator);
  });

  it("takes the base of a bridged copy from its total supply", async () => {
    const { port, calls } = portOf({ native: "0x00000000000000000000000000000000000000cc" });
    expect(await port.reading(chainId, token)).toMatchObject({ isCopy: true, base: 7_000n });
    expect(calls.find((call) => call.functionName === "totalSupply")?.address).toBe(token);
  });

  it("answers null for a mediator without the bound (the view reverts or does not exist)", async () => {
    expect(await portOf({ fail: "queueLength" }).port.reading(chainId, token)).toBeNull();
  });

  it("refuses a chain that is not in the pair by answering null", async () => {
    expect(await portOf({}).port.reading(5, token)).toBeNull();
  });
});

describe("the place of an entry", () => {
  const entry = (remaining: bigint): Entry => [recipient, false, 100n, remaining, "0x", 0n];

  it("adds up what the entries from the head wait for, its own included", async () => {
    const { port } = portOf({ head: 4n, entries: { "4": entry(30n), "5": entry(40n), "6": entry(50n) } });
    expect(await port.entry(chainId, token, 6n)).toEqual({ entry: { recipient, withCall: false, value: 100n, remaining: 50n }, owed: 120n, exact: true });
  });

  it("treats an entry at the head as owing only itself", async () => {
    const { port } = portOf({ head: 4n, entries: { "4": entry(30n) } });
    expect(await port.entry(chainId, token, 4n)).toMatchObject({ owed: 30n, exact: true });
  });

  it("counts an entry ahead that reads as empty as nothing", async () => {
    const { port } = portOf({ head: 4n, entries: { "5": entry(40n) } });
    expect(await port.entry(chainId, token, 5n)).toMatchObject({ owed: 40n, exact: true });
  });

  it("says the entry left the queue when it reads as all zero", async () => {
    expect(await portOf({ head: 4n }).port.entry(chainId, token, 2n)).toEqual({ entry: null, owed: 0n, exact: true });
  });

  it("uses the total of the queue as an upper bound when it is too long to add up", async () => {
    const place = BigInt(MAXIMUM_ENTRIES_READ) + 4n;
    const { port, calls } = portOf({ head: 4n, total: 9_000n, entries: { [String(place)]: entry(30n) } });
    expect(await port.entry(chainId, token, place)).toEqual({ entry: { recipient, withCall: false, value: 100n, remaining: 30n }, owed: 9_000n, exact: false });
    expect(calls.filter((call) => call.functionName === "queuedReleaseAt")).toHaveLength(1);
  });

  it("answers null when the chain cannot be read", async () => {
    expect(await portOf({ fail: "queuedReleaseAt" }).port.entry(chainId, token, 4n)).toBeNull();
  });

  it("answers null for the parked listing when the chain cannot be read", async () => {
    expect(await portOf({ fail: "queueHead" }).port.parked(chainId, token)).toBeNull();
  });
});
