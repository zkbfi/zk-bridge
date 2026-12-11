import { encodeErrorResult, zeroAddress } from "viem";
import { tokenMediatorAbi } from "@zk-bridge/shared";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_PAIR } from "@terminal/data/fixtures";
import type { ConnectionRuntime } from "@terminal/data/connection-runtime";
import { createQueuePort, MAXIMUM_PARKED_SCAN } from "../../src/queue/queue-port";

const token = "0x00000000000000000000000000000000000000aa";
const recipient = "0x00000000000000000000000000000000000000bb";
const chainId = FIXTURE_PAIR.second.chainId;

type Call = { readonly functionName: string; readonly args: readonly unknown[] };
type Parked = readonly [string, boolean, bigint, bigint, string, bigint];

/**
 * A port over a fake chain. `parkedTotal` reverts when `oldMediator` is set (the view is missing on an older deployment).
 * `parked` answers the parked entries by place. `refusal` is the error that `releaseParked` simulation reverts with.
 */
const portOf = (facts: { readonly total?: bigint; readonly head?: bigint; readonly length?: bigint; readonly parked?: Record<string, Parked>; readonly oldMediator?: boolean; readonly refusal?: Error | null; readonly simulated?: boolean; readonly readFails?: boolean }) => {
  const calls: Call[] = [];
  const readContract = vi.fn(async (call: Call) => {
    calls.push(call);
    if (facts.readFails) throw new Error("network is down");
    if (call.functionName === "parkedTotal" && facts.oldMediator) throw new Error("execution reverted");
    if (call.functionName === "parkedReleaseAt") return facts.parked?.[String(call.args[1])] ?? [zeroAddress, false, 0n, 0n, "0x", 0n];
    const answers: Record<string, unknown> = { parkedTotal: facts.total ?? 0n, queueHead: facts.head ?? 10n, queueLength: facts.length ?? 2n };
    return answers[call.functionName];
  });
  const simulateContract = vi.fn(async (call: Call) => {
    calls.push(call);
    if (facts.refusal) throw facts.refusal;
    return { result: undefined };
  });
  const connection = { chainAccess: { flowClient: () => ({ readContract, simulateContract }) } } as unknown as ConnectionRuntime;
  return { port: createQueuePort({ pair: FIXTURE_PAIR, connection }), calls, simulateContract };
};

/** A revert with the encoded data of a named error of the mediator, as the chain sends it. */
const namedRevert = (errorName: "ReleaseRefused" | "NotParked"): Error => {
  const data = encodeErrorResult({ abi: tokenMediatorAbi, errorName, args: errorName === "NotParked" ? [token, 7n] : [token, recipient, 60n] } as Parameters<typeof encodeErrorResult>[0]);
  return Object.assign(new Error("execution reverted"), { data });
};

describe("the parked reading", () => {
  it("reads as none parked on a mediator without the view, and never throws", async () => {
    const { port } = portOf({ oldMediator: true });
    expect(await port.parked(chainId, token)).toEqual({ total: 0n, entries: [], complete: true });
  });

  it("reads as none parked when the total is zero, without scanning", async () => {
    const { port, calls } = portOf({ total: 0n });
    expect(await port.parked(chainId, token)).toEqual({ total: 0n, entries: [], complete: true });
    expect(calls.map((call) => call.functionName)).toEqual(["parkedTotal"]);
  });

  it("finds the parked entry by place and stops once its owed total is found", async () => {
    const parked: Record<string, Parked> = { "7": [recipient, false, 100n, 60n, "0x", 0n] };
    const { port } = portOf({ total: 60n, head: 10n, length: 2n, parked });
    expect(await port.parked(chainId, token)).toEqual({
      total: 60n,
      entries: [{ queueIndex: 7n, recipient, withCall: false, value: 100n, remaining: 60n }],
      complete: true,
    });
  });

  it("reports incomplete when the owed total is not found within the scan", async () => {
    const { port } = portOf({ total: 60n, head: BigInt(MAXIMUM_PARKED_SCAN) + 50n, length: 0n, parked: {} });
    const reading = await port.parked(chainId, token);
    expect(reading).toEqual({ total: 60n, entries: [], complete: false });
  });
});

describe("the retry check", () => {
  it("says it would pay when the simulation does not revert", async () => {
    const { port, simulateContract } = portOf({});
    expect(await port.checkParkedRetry(chainId, token, 7n)).toEqual({ kind: "pays" });
    expect(simulateContract.mock.calls[0]?.[0]).toMatchObject({ functionName: "releaseParked", args: [token, 7n] });
  });

  it("says the named error when the chain reverts with one", async () => {
    const { port } = portOf({ refusal: namedRevert("ReleaseRefused") });
    expect(await port.checkParkedRetry(chainId, token, 7n)).toEqual({ kind: "refused", errorName: "ReleaseRefused" });
  });

  it("says unreadable when the chain gives no named revert", async () => {
    const { port } = portOf({ refusal: new Error("network is down") });
    expect(await port.checkParkedRetry(chainId, token, 7n)).toEqual({ kind: "unreadable" });
  });
});

describe("the single parked reads", () => {
  it("reads the parked total, and none on a mediator without the view", async () => {
    expect(await portOf({ total: 60n }).port.parkedTotal(chainId, token)).toBe(60n);
    expect(await portOf({ oldMediator: true }).port.parkedTotal(chainId, token)).toBe(0n);
  });

  it("confirms a place: the entry while it is parked, and null once it reads as all zero", async () => {
    const parked: Record<string, Parked> = { "7": [recipient, false, 100n, 60n, "0x", 0n] };
    const { port } = portOf({ parked });
    expect(await port.parkedEntry(chainId, token, 7n)).toEqual({ queueIndex: 7n, recipient, withCall: false, value: 100n, remaining: 60n });
    expect(await port.parkedEntry(chainId, token, 8n)).toBeNull();
  });

  it("reads null when the chain cannot answer the confirmation", async () => {
    const { port } = portOf({ readFails: true });
    expect(await port.parkedEntry(chainId, token, 7n)).toBeNull();
  });
});
