import { describe, expect, it } from "vitest";
import { indexTokens } from "../src/api-views.js";
import { QUEUE_MATURITY_WINDOWS, approximateDuration, estimateQueueWait, queuedView, type QueueWaitInput } from "../src/queue.js";

const DAY = 86_400n;
const input = (patch: Partial<QueueWaitInput>): QueueWaitInput => ({
  owed: 100n,
  allowanceNow: 0n,
  base: 1_000n,
  shareBps: 1_000n,
  windowSeconds: DAY,
  now: 10n * DAY + 3_600n,
  shrinking: true,
  ...patch,
});

describe("estimateQueueWait", () => {
  it("is now when the allowance of the window covers what is owed", () => {
    expect(estimateQueueWait(input({ owed: 50n, allowanceNow: 50n }))).toEqual({ kind: "now" });
  });

  it("waits for the next window when it needs one: the time to the next boundary of the fixed windows", () => {
    // 100 owed, 0 left now; the next window pays 10% of 1000 = 100.
    expect(estimateQueueWait(input({}))).toEqual({ kind: "later", seconds: 82_800, latestSeconds: 82_800 + QUEUE_MATURITY_WINDOWS * 86_400 });
  });

  it("lowers the base of a native token by what each window pays", () => {
    // 100, then 90, then 81: 100 + 90 = 190 < 200 <= 271, so three windows.
    expect(estimateQueueWait(input({ owed: 200n }))).toMatchObject({ kind: "later", seconds: 82_800 + 2 * 86_400 });
  });

  it("takes the part that this window still allows off the base and the amount", () => {
    // 150 owed, 60 left now: 90 remain, base 940, the next window pays 94.
    expect(estimateQueueWait(input({ owed: 150n, allowanceNow: 60n }))).toMatchObject({ kind: "later", seconds: 82_800 });
  });

  it("keeps the base of a bridged copy as it is", () => {
    expect(estimateQueueWait(input({ owed: 300n, shrinking: false }))).toMatchObject({ kind: "later", seconds: 82_800 + 2 * 86_400 });
  });

  it("is unknown when the base allows nothing", () => {
    expect(estimateQueueWait(input({ base: 0n }))).toEqual({ kind: "unknown" });
    expect(estimateQueueWait(input({ base: 50n, allowanceNow: 80n, owed: 100n }))).toEqual({ kind: "unknown" });
  });

  it("is unknown when it would take longer than the estimate counts", () => {
    expect(estimateQueueWait(input({ owed: 10n ** 30n, base: 10n ** 30n, shareBps: 1n, shrinking: false }))).toEqual({ kind: "unknown" });
  });

  it("pays at least one unit per window and at most the base", () => {
    expect(estimateQueueWait(input({ owed: 3n, base: 1n, shareBps: 1n, shrinking: false }))).toMatchObject({ kind: "later", seconds: 82_800 + 2 * 86_400 });
    expect(estimateQueueWait(input({ owed: 5n, base: 5n, shareBps: 10_000n }))).toMatchObject({ kind: "later", seconds: 82_800 });
  });
});

describe("approximateDuration", () => {
  it("names minutes, hours and days", () => {
    expect(approximateDuration(10)).toBe("about 1 minute");
    expect(approximateDuration(40 * 60)).toBe("about 40 minutes");
    expect(approximateDuration(5 * 3_600)).toBe("about 5 hours");
    expect(approximateDuration(129_599)).toBe("about 36 hours");
    expect(approximateDuration(86_400 * 20)).toBe("about 20 days");
  });
  it("rounds at the thresholds", () => {
    expect(approximateDuration(5_400)).toBe("about 2 hours");
    expect(approximateDuration(129_600)).toBe("about 2 days");
    expect(approximateDuration(86_400 * 1.4)).toBe("about 34 hours");
  });
});

describe("queuedView", () => {
  it("shows amounts as strings, the paid part, and the token", () => {
    const index = indexTokens([{ chainId: 369, address: "0xbb", name: "Tether", symbol: "USDT", decimals: 6, metadataRead: true, isBridgedCopy: true, homeChainId: 1, homeToken: "0xaa", registeredTransactionHash: null, registeredBlockNumber: null, registeredTimestamp: null }]);
    const view = queuedView(
      { messageId: "0x01", chainId: 369, token: "0xbb", recipient: "0x22", value: 100n, remaining: 40n, queueIndex: 7n, state: "open", queuedTransactionHash: "0x99", queuedTimestamp: 10n, updatedTimestamp: 20n },
      index,
    );
    expect(view).toMatchObject({ value: "100", remaining: "40", paid: "60", queueIndex: 7, state: "open", queuedAt: 10, updatedAt: 20, token: { symbol: "USDT" } });
  });
});
