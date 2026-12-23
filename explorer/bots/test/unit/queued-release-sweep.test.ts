import { decodeFunctionData, type Address, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import { tokenMediatorAbi } from "@zk-bridge/shared";
import type { CallRequest, ReceiptSummary, SendRequest, Simulation, TransactionPort } from "../../src/chain/transactions.ts";
import type { IndexerClient, QueuedReleaseItem } from "../../src/indexer/client.ts";
import { createQueuedReleaseSweep, withQueuedRelease, type QueuedReleaseSweepDependencies } from "../../src/runner/queued-release-sweep.ts";
import { createSerialQueue } from "../../src/runner/serial-queue.ts";
import { INITIAL_RUNNER_STATE, type RunnerState } from "../../src/runner/state.ts";
import type { StateStore } from "../../src/runtime/state-file.ts";
import { memoryLogger } from "../support/builders.ts";

const MEDIATOR = "0x00000000000000000000000000000000000000bb" as Address;
const TOKEN = "0x00000000000000000000000000000000000000aa" as Address;
const CHAIN_ID = 943;
const WINDOW_SECONDS = 86_400n;
const GAS_PER_ENTRY = 1_000_000n;

interface MediatorModel {
  queueLength: bigint;
  queueHead: bigint;
  allowance: bigint;
  timestamp: bigint;
  /** Entries that a call pays in this model: the head moves by the entries it pays. */
  payEntries: (entries: bigint) => bigint;
}

/** A mediator that the test moves. `payEntries` decides how many entries a call pays. */
function mediatorModel(overrides: Partial<MediatorModel> = {}): MediatorModel {
  return {
    queueLength: 10n,
    queueHead: 0n,
    allowance: 1_000n,
    timestamp: WINDOW_SECONDS * 7n + 10n,
    payEntries: (entries) => entries,
    ...overrides,
  };
}

function receipt(overrides: Partial<ReceiptSummary> = {}): ReceiptSummary {
  return { hash: `0x${"ab".repeat(32)}` as Hex, success: true, gasUsed: 100_000n, effectiveGasPrice: 2n, blockNumber: 1n, logs: [], ...overrides };
}

function memoryState(initial: RunnerState = INITIAL_RUNNER_STATE): StateStore<RunnerState> & { current: RunnerState } {
  const store = {
    current: initial,
    async load() {
      return store.current;
    },
    async update(mutate: (state: RunnerState) => RunnerState) {
      store.current = mutate(store.current);
      return store.current;
    },
  };
  return store;
}

/**
 * Builds the sweep over a model. The chain simulates a call at `GAS_PER_ENTRY` per entry, sends what the test says, and
 * moves the model's head by what `payEntries` returns.
 */
function harness(options: {
  model?: MediatorModel;
  enabled?: boolean;
  maximumEntriesPerCall?: number;
  maximumGasPerCall?: bigint;
  unpaidSpendCapWei?: bigint | null;
  listing?: QueuedReleaseItem[];
  parkedListing?: QueuedReleaseItem[];
  /** The `parkedTotal` of every token. Undefined: the mediator has no such view (an older deployment). */
  parkedTotal?: bigint;
  simulation?: (request: CallRequest) => Simulation;
  send?: (request: SendRequest) => Promise<ReceiptSummary>;
  state?: StateStore<RunnerState> & { current: RunnerState };
  /** Every read of the mediator fails once a call was sent: the read after the send fails. */
  readAfterSendFails?: boolean;
}) {
  const model = options.model ?? mediatorModel();
  const state = options.state ?? memoryState();
  const logs = memoryLogger();
  const sends: SendRequest[] = [];
  const simulations: CallRequest[] = [];
  const entriesOf = (data: Hex): bigint => (decodeFunctionData({ abi: tokenMediatorAbi, data }).args as readonly unknown[])[1] as bigint;
  const chain = {
    chainId: CHAIN_ID,
    async simulate(request: CallRequest): Promise<Simulation> {
      simulations.push(request);
      if (options.simulation !== undefined) return options.simulation(request);
      return { ok: true, gas: GAS_PER_ENTRY * entriesOf(request.data) };
    },
    async feeQuote() {
      return { baseFee: 1n, priorityFee: 1n };
    },
    async send(request: SendRequest) {
      sends.push(request);
      if (options.send !== undefined) return options.send(request);
      const paid = model.payEntries(entriesOf(request.data));
      model.queueHead += paid;
      model.queueLength -= paid;
      return receipt();
    },
  } as unknown as TransactionPort;
  const client = {
    async readContract({ functionName }: { functionName: string }) {
      if (options.readAfterSendFails === true && sends.length > 0) throw new Error("node unavailable");
      if (functionName === "queueLength") return model.queueLength;
      if (functionName === "queueHead") return model.queueHead;
      if (functionName === "allowanceRemaining") return model.allowance;
      if (functionName === "boundWindowSeconds") return WINDOW_SECONDS;
      if (functionName === "parkedTotal" && options.parkedTotal !== undefined) return options.parkedTotal;
      throw new Error(`unexpected read ${functionName}`);
    },
    async getBlock() {
      return { timestamp: model.timestamp };
    },
  };
  const indexer = {
    listQueuedReleases: vi.fn(async (_chainId: number, state?: string) => ({
      items: state === "parked" ? (options.parkedListing ?? []) : (options.listing ?? [{ token: { address: TOKEN } }] as QueuedReleaseItem[]),
    })),
  } as unknown as Pick<IndexerClient, "listQueuedReleases">;
  const dependencies: QueuedReleaseSweepDependencies = {
    enabled: options.enabled ?? true,
    chainId: CHAIN_ID,
    mediator: MEDIATOR,
    client: client as unknown as QueuedReleaseSweepDependencies["client"],
    chain,
    indexer,
    state,
    queue: createSerialQueue(),
    now: () => 1_000_000,
    maximumEntriesPerCall: options.maximumEntriesPerCall ?? 5,
    maximumGasPerCall: options.maximumGasPerCall ?? 10_000_000n,
    unpaidSpendCapWei: options.unpaidSpendCapWei === undefined ? 10n ** 18n : options.unpaidSpendCapWei,
    logger: logs.logger,
  };
  return { sweep: createQueuedReleaseSweep(dependencies), model, state, sends, simulations, indexer, logs };
}

describe("queued-release sweep", () => {
  it("sends nothing and reads nothing when the sweep is off", async () => {
    const run = harness({ enabled: false });
    expect(await run.sweep.sweep()).toEqual({ calls: 0, skipped: {}, failed: 0 });
    expect(run.sends).toHaveLength(0);
    expect(run.indexer.listQueuedReleases).not.toHaveBeenCalled();
  });

  it("does nothing when the indexer lists no queue", async () => {
    const run = harness({ listing: [] });
    expect(await run.sweep.sweep()).toEqual({ calls: 0, skipped: {}, failed: 0 });
    expect(run.sends).toHaveLength(0);
  });

  it("pays a queue that has an allowance, with the entry cap, and records the call and its gas", async () => {
    const run = harness({ maximumEntriesPerCall: 4 });
    const summary = await run.sweep.sweep();
    expect(summary.calls).toBe(1);
    expect(run.sends).toHaveLength(1);
    const decoded = decodeFunctionData({ abi: tokenMediatorAbi, data: run.sends[0]!.data });
    expect(decoded.functionName).toBe("releaseQueued");
    // The decoder returns the token in checksum case, so the address is compared lower-cased.
    expect(decoded.args?.map((argument) => String(argument).toLowerCase())).toEqual([TOKEN, "4"]);
    expect(run.state.current.queuedReleases[`${CHAIN_ID}:${TOKEN}`]).toEqual({ windowIndex: "7", stoppedAtLimit: true });
    expect(run.state.current.unpaidSpend).toEqual([{ id: receipt().hash, atMilliseconds: 1_000_000, wei: "200000" }]);
    const paid = run.logs.events().find((event) => event.event === "queued_release_sent");
    expect(paid).toMatchObject({ gasUsed: "100000", maxEntries: "4" });
  });

  it("does not call a queue whose window allows nothing", async () => {
    const run = harness({ model: mediatorModel({ allowance: 0n }) });
    expect(await run.sweep.sweep()).toEqual({ calls: 0, skipped: { "no-allowance": 1 }, failed: 0 });
    expect(run.sends).toHaveLength(0);
  });

  it("does not call a second time in the same window when the first call did not reach its entry limit", async () => {
    // The window pays one entry only: the call stops early, so the head moves by 1 of the 5 asked for.
    const run = harness({ model: mediatorModel({ payEntries: () => 1n }) });
    await run.sweep.sweep();
    expect(run.sends).toHaveLength(1);
    const second = await run.sweep.sweep();
    expect(second.skipped).toEqual({ "already-paid-this-window": 1 });
    expect(run.sends).toHaveLength(1);
  });

  it("calls again in the same window when the first call stopped at its entry limit", async () => {
    const run = harness({ maximumEntriesPerCall: 2 });
    await run.sweep.sweep();
    expect(run.state.current.queuedReleases[`${CHAIN_ID}:${TOKEN}`]).toEqual({ windowIndex: "7", stoppedAtLimit: true });
    await run.sweep.sweep();
    expect(run.sends).toHaveLength(2);
  });

  it("calls again after the window rolled over, even when the last call did not reach its limit", async () => {
    const run = harness({ model: mediatorModel({ payEntries: () => 1n }) });
    await run.sweep.sweep();
    run.model.timestamp = WINDOW_SECONDS * 8n + 1n;
    await run.sweep.sweep();
    expect(run.sends).toHaveLength(2);
    expect(run.state.current.queuedReleases[`${CHAIN_ID}:${TOKEN}`]?.windowIndex).toBe("8");
  });

  it("skips a call that would revert and sends nothing", async () => {
    const run = harness({ simulation: () => ({ ok: false, reason: "TokenMediator: release refused" }) });
    expect(await run.sweep.sweep()).toEqual({ calls: 0, skipped: { "estimate-reverted": 1 }, failed: 0 });
    expect(run.sends).toHaveLength(0);
    expect(run.logs.events().find((event) => event.event === "queued_release_skipped")).toMatchObject({ reason: "estimate-reverted" });
  });

  it("halves the entries of a call above the gas cap until it fits", async () => {
    // Five entries cost 5,000,000 gas, two cost 2,000,000: the cap of 2,500,000 admits two.
    const run = harness({ maximumEntriesPerCall: 5, maximumGasPerCall: 2_500_000n });
    await run.sweep.sweep();
    expect(run.simulations.map((request) => decodeFunctionData({ abi: tokenMediatorAbi, data: request.data }).args?.[1])).toEqual([5n, 2n]);
    expect(run.sends).toHaveLength(1);
    expect(decodeFunctionData({ abi: tokenMediatorAbi, data: run.sends[0]!.data }).args?.[1]).toBe(2n);
  });

  it("skips a queue whose single entry is above the gas cap", async () => {
    const run = harness({ maximumGasPerCall: 500_000n });
    expect(await run.sweep.sweep()).toEqual({ calls: 0, skipped: { "gas-over-cap": 1 }, failed: 0 });
    expect(run.sends).toHaveLength(0);
  });

  it("sends nothing when the chain has no unpaid spend cap", async () => {
    const run = harness({ unpaidSpendCapWei: null });
    expect(await run.sweep.sweep()).toEqual({ calls: 0, skipped: { "unpaid-spend-cap": 1 }, failed: 0 });
    expect(run.sends).toHaveLength(0);
  });

  it("sends nothing when the worst case of the call would pass the daily cap", async () => {
    // The worst case is gas times the maximum fee: (5,000,000 + 30 %) times 3 wei, far above 1,000 wei.
    const run = harness({ unpaidSpendCapWei: 1_000n });
    expect(await run.sweep.sweep()).toEqual({ calls: 0, skipped: { "unpaid-spend-cap": 1 }, failed: 0 });
    expect(run.sends).toHaveLength(0);
  });

  it("charges the worst case and reports a failure when the send throws", async () => {
    const run = harness({ send: async () => Promise.reject(new Error("nonce too low")) });
    const summary = await run.sweep.sweep();
    expect(summary).toEqual({ calls: 0, skipped: {}, failed: 1 });
    const [spend] = run.state.current.unpaidSpend;
    expect(spend?.wei).not.toBe("0");
    expect(run.state.current.queuedReleases[`${CHAIN_ID}:${TOKEN}`]).toEqual({ windowIndex: "7", stoppedAtLimit: false });
  });

  it("records a reverted call so that the window is not retried, and logs it", async () => {
    const run = harness({ send: async () => receipt({ success: false }), model: mediatorModel() });
    const summary = await run.sweep.sweep();
    expect(summary.calls).toBe(1);
    expect(run.state.current.queuedReleases[`${CHAIN_ID}:${TOKEN}`]).toEqual({ windowIndex: "7", stoppedAtLimit: false });
    expect(run.logs.events().find((event) => event.event === "queued_release_reverted")).toBeDefined();
  });

  it("pays each token once even when the indexer lists it twice", async () => {
    const run = harness({ listing: [{ token: { address: TOKEN } }, { token: { address: TOKEN.toUpperCase().replace("0X", "0x") as Address } }] as QueuedReleaseItem[] });
    await run.sweep.sweep();
    expect(run.sends).toHaveLength(1);
  });

  it("a failure of the indexer listing is logged and sends nothing", async () => {
    const run = harness({});
    vi.mocked(run.indexer.listQueuedReleases).mockRejectedValueOnce(new Error("indexer down"));
    expect(await run.sweep.sweep()).toEqual({ calls: 0, skipped: {}, failed: 1 });
    expect(run.sends).toHaveLength(0);
  });

  it("skips an entry of the indexer listing that has no token", async () => {
    const run = harness({ listing: [{ token: null }, { token: { address: TOKEN } }] as QueuedReleaseItem[] });
    await run.sweep.sweep();
    expect(run.sends).toHaveLength(1);
  });

  it("counts a call whose read after the send fails as not settled, and logs the failed read", async () => {
    const run = harness({ readAfterSendFails: true, maximumEntriesPerCall: 4 });
    const summary = await run.sweep.sweep();
    expect(summary.calls).toBe(1);
    expect(run.state.current.queuedReleases[`${CHAIN_ID}:${TOKEN}`]).toEqual({ windowIndex: "7", stoppedAtLimit: false });
    expect(run.logs.events().some((event) => event.event === "queued_release_readback_failed")).toBe(true);
    expect(run.logs.events().find((event) => event.event === "queued_release_sent")).toMatchObject({ headAfter: null });
  });
});

describe("withQueuedRelease", () => {
  it("writes the record of the queue and the spend, and leaves the rest of the state", () => {
    const next = withQueuedRelease(INITIAL_RUNNER_STATE, {
      key: "943:0xabc",
      record: { windowIndex: "3", stoppedAtLimit: true },
      spend: { id: "0xhash", wei: 42n },
      now: 1_000,
    });
    expect(next.queuedReleases).toEqual({ "943:0xabc": { windowIndex: "3", stoppedAtLimit: true } });
    expect(next.unpaidSpend).toEqual([{ id: "0xhash", atMilliseconds: 1_000, wei: "42" }]);
    expect(next.finished).toEqual(INITIAL_RUNNER_STATE.finished);
  });
});

describe("the parked entries of a queue", () => {
  const parkedItem = (queueIndex: number): QueuedReleaseItem => ({ token: { address: TOKEN }, queueIndex }) as QueuedReleaseItem;
  const onlyParkedCalls = (request: CallRequest): Simulation => ({ ok: true, gas: 60_000n + 0n * BigInt(request.data.length) });

  it("logs a parked release that reverted on chain, and counts the call", async () => {
    const run = harness({ listing: [], parkedListing: [parkedItem(2)], parkedTotal: 100n, simulation: onlyParkedCalls, send: async () => receipt({ success: false }) });
    const summary = await run.sweep.sweep();
    expect(summary).toEqual({ calls: 1, skipped: {}, failed: 0 });
    expect(run.logs.events().map((event) => event.event)).toContain("parked_release_reverted");
    expect(run.logs.events().map((event) => event.event)).not.toContain("parked_release_paid");
  });

  it("logs a parked release whose send throws, and counts it as failed", async () => {
    const run = harness({ listing: [], parkedListing: [parkedItem(2)], parkedTotal: 100n, simulation: onlyParkedCalls, send: async () => { throw new Error("the node is down"); } });
    const summary = await run.sweep.sweep();
    expect(summary).toMatchObject({ failed: 1 });
    expect(run.logs.events().find((event) => event.event === "parked_release_failed")).toMatchObject({ queueIndex: "2" });
  });

  it("retries a parked entry whose simulation passes, with releaseParked for its index", async () => {
    const run = harness({ listing: [], parkedListing: [parkedItem(2)], parkedTotal: 100n, simulation: onlyParkedCalls });
    const summary = await run.sweep.sweep();
    expect(run.sends).toHaveLength(1);
    const call = decodeFunctionData({ abi: tokenMediatorAbi, data: run.sends[0]!.data });
    expect(call.functionName).toBe("releaseParked");
    expect(String(call.args?.[0]).toLowerCase()).toBe(TOKEN);
    expect(call.args?.[1]).toBe(2n);
    expect(summary).toEqual({ calls: 1, skipped: {}, failed: 0 });
  });

  it("sends nothing for a parked entry that does not simulate (still refused, or already paid)", async () => {
    const run = harness({
      listing: [],
      parkedListing: [parkedItem(2)],
      parkedTotal: 100n,
      simulation: () => ({ ok: false, reason: "execution reverted (revert data 0x00000000)" }),
    });
    const summary = await run.sweep.sweep();
    expect(run.sends).toEqual([]);
    expect(summary.skipped).toEqual({ "parked-not-payable": 1 });
  });

  it("looks at no parked entry of a token whose parked total is zero", async () => {
    const run = harness({ listing: [], parkedListing: [parkedItem(2)], parkedTotal: 0n, simulation: onlyParkedCalls });
    await run.sweep.sweep();
    expect(run.simulations).toEqual([]);
    expect(run.sends).toEqual([]);
  });

  it("does nothing and fails nothing against a mediator without the parked views (an older deployment)", async () => {
    const run = harness({ listing: [], parkedListing: [parkedItem(2)], simulation: onlyParkedCalls });
    const summary = await run.sweep.sweep();
    expect(run.sends).toEqual([]);
    expect(summary).toEqual({ calls: 0, skipped: {}, failed: 0 });
  });

  it("skips a parked retry above the gas cap, and one above the unpaid spend cap", async () => {
    const overGas = harness({ listing: [], parkedListing: [parkedItem(2)], parkedTotal: 100n, maximumGasPerCall: 10n, simulation: onlyParkedCalls });
    expect((await overGas.sweep.sweep()).skipped).toEqual({ "gas-over-cap": 1 });
    expect(overGas.sends).toEqual([]);
    const overSpend = harness({ listing: [], parkedListing: [parkedItem(2)], parkedTotal: 100n, unpaidSpendCapWei: 1n, simulation: onlyParkedCalls });
    expect((await overSpend.sweep.sweep()).skipped).toEqual({ "unpaid-spend-cap": 1 });
    expect(overSpend.sends).toEqual([]);
  });

  it("ignores a parked item that has no queue index (an indexer without the field)", async () => {
    const run = harness({ listing: [], parkedListing: [{ token: { address: TOKEN } } as QueuedReleaseItem], parkedTotal: 100n, simulation: onlyParkedCalls });
    await run.sweep.sweep();
    expect(run.simulations).toEqual([]);
  });
});

