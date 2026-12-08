import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUEUED_RELEASE_GAS_CAP,
  decideQueuedRelease,
  gasCapOf,
  isWithinGasCap,
  nextSmallerEntryCount,
  queuedReleaseKey,
  queuedReleaseSettled,
  windowIndexOf,
  type QueueSnapshot,
} from "../../src/runner/queued-release.ts";
import type { QueuedReleaseRecord } from "../../src/runner/state.ts";

const TOKEN = "0x00000000000000000000000000000000000000aa";
const WINDOW = 86_400n;

function snapshot(overrides: Partial<QueueSnapshot> = {}): QueueSnapshot {
  return { queueLength: 3n, queueHead: 10n, allowanceRemaining: 1_000n, windowIndex: 500n, ...overrides };
}

function record(overrides: Partial<QueuedReleaseRecord> = {}): QueuedReleaseRecord {
  return { windowIndex: "500", stoppedAtLimit: false, ...overrides };
}

describe("decideQueuedRelease", () => {
  it("skips a queue that is empty", () => {
    expect(decideQueuedRelease({ snapshot: snapshot({ queueLength: 0n }), record: null, maximumEntriesPerCall: 5 })).toEqual({ kind: "skip", reason: "no-queue" });
  });

  it("skips a queue whose window allows nothing", () => {
    expect(decideQueuedRelease({ snapshot: snapshot({ allowanceRemaining: 0n }), record: null, maximumEntriesPerCall: 5 })).toEqual({ kind: "skip", reason: "no-allowance" });
  });

  it("calls when the allowance is there and no call was made yet", () => {
    expect(decideQueuedRelease({ snapshot: snapshot(), record: null, maximumEntriesPerCall: 5 })).toEqual({ kind: "call", maxEntries: 3n });
  });

  it("caps the entries of one call at the configured maximum", () => {
    expect(decideQueuedRelease({ snapshot: snapshot({ queueLength: 40n }), record: null, maximumEntriesPerCall: 5 })).toEqual({ kind: "call", maxEntries: 5n });
  });

  it("does not call twice in one window when the last call did not stop at its entry limit", () => {
    expect(decideQueuedRelease({ snapshot: snapshot(), record: record({ stoppedAtLimit: false }), maximumEntriesPerCall: 5 })).toEqual({
      kind: "skip",
      reason: "already-paid-this-window",
    });
  });

  it("calls again in the same window when the last call stopped at its entry limit", () => {
    expect(decideQueuedRelease({ snapshot: snapshot({ queueLength: 9n }), record: record({ stoppedAtLimit: true }), maximumEntriesPerCall: 5 })).toEqual({
      kind: "call",
      maxEntries: 5n,
    });
  });

  it("calls again when the window rolled over, even after a call that did not stop at its limit", () => {
    expect(decideQueuedRelease({ snapshot: snapshot({ windowIndex: 501n }), record: record({ stoppedAtLimit: false }), maximumEntriesPerCall: 5 })).toEqual({
      kind: "call",
      maxEntries: 3n,
    });
  });
});

describe("queuedReleaseSettled", () => {
  it("is true when the head moved by the whole entry count and entries still wait", () => {
    expect(queuedReleaseSettled({ headBefore: 10n, headAfter: 15n, maxEntries: 5n, queueLengthAfter: 2n })).toBe(true);
  });

  it("is false when the head moved less than the entry count", () => {
    expect(queuedReleaseSettled({ headBefore: 10n, headAfter: 12n, maxEntries: 5n, queueLengthAfter: 2n })).toBe(false);
  });

  it("is false when the queue emptied, even if the head moved by the entry count", () => {
    expect(queuedReleaseSettled({ headBefore: 10n, headAfter: 15n, maxEntries: 5n, queueLengthAfter: 0n })).toBe(false);
  });

  it("is false when the head did not move at all", () => {
    expect(queuedReleaseSettled({ headBefore: 10n, headAfter: 10n, maxEntries: 5n, queueLengthAfter: 4n })).toBe(false);
  });
});

describe("windowIndexOf", () => {
  it("divides the block timestamp by the window length", () => {
    expect(windowIndexOf({ timestamp: 86_400n * 7n + 5n, windowSeconds: WINDOW })).toBe(7n);
  });

  it("changes exactly at the window boundary", () => {
    expect(windowIndexOf({ timestamp: 86_400n * 8n - 1n, windowSeconds: WINDOW })).toBe(7n);
    expect(windowIndexOf({ timestamp: 86_400n * 8n, windowSeconds: WINDOW })).toBe(8n);
  });

  it("throws on a window length of zero, which the mediator never reports", () => {
    expect(() => windowIndexOf({ timestamp: 1n, windowSeconds: 0n })).toThrow(RangeError);
  });
});

describe("gas cap", () => {
  it("uses the per-chain setting when one is given", () => {
    expect(gasCapOf({ "943": 4_000_000 }, 943)).toBe(4_000_000n);
  });

  it("uses the default for a chain with no setting", () => {
    expect(gasCapOf({ "943": 4_000_000 }, 369)).toBe(DEFAULT_QUEUED_RELEASE_GAS_CAP);
  });

  it("accepts a gas amount at the cap and refuses one above it", () => {
    expect(isWithinGasCap({ gas: 6_000_000n, cap: 6_000_000n })).toBe(true);
    expect(isWithinGasCap({ gas: 6_000_001n, cap: 6_000_000n })).toBe(false);
  });
});

describe("nextSmallerEntryCount", () => {
  it("halves the count and stops at one", () => {
    expect(nextSmallerEntryCount(5n)).toBe(2n);
    expect(nextSmallerEntryCount(2n)).toBe(1n);
    expect(nextSmallerEntryCount(1n)).toBeNull();
  });
});

describe("queuedReleaseKey", () => {
  it("names one queue by chain and lower-case token address", () => {
    expect(queuedReleaseKey({ chainId: 943, token: "0x00000000000000000000000000000000000000AA" })).toBe(`943:${TOKEN}`);
  });
});
