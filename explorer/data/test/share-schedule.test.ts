import { describe, expect, it } from "vitest";
import {
  ageWindowsAt,
  flatShareAllowance,
  scheduledShareBps,
  scheduledWindowAllowance,
  shareAt,
  UNCAPPED_SHARE_BPS,
  UNCAPPED_WINDOW_ALLOWANCE,
  windowsToClear,
} from "../src/share-schedule.js";

const DAY = 86_400n;

describe("scheduledShareBps", () => {
  // The same boundaries as the Solidity schedule tests: day 29 and 30, 89 and 90, 119 and 120, 509 and 510.
  it.each([
    [29, UNCAPPED_SHARE_BPS],
    [30, 2_500n],
    [89, 2_500n],
    [90, 2_400n],
    [119, 2_400n],
    [120, 2_300n],
    [509, 1_100n],
    [510, 1_000n],
    [900, 1_000n],
  ])("is the schedule's share at age %i windows", (ageWindows, expected) => {
    expect(scheduledShareBps(ageWindows, 1n)).toBe(expected);
  });

  it("never goes below the mediator's floor once capped", () => {
    expect(scheduledShareBps(600, 1_500n)).toBe(1_500n);
    expect(scheduledShareBps(10, 1_500n)).toBe(UNCAPPED_SHARE_BPS);
  });
});

describe("ageWindowsAt", () => {
  it("counts whole windows from the first relay", () => {
    expect(ageWindowsAt(10n * DAY, 10n * DAY + DAY * 29n + 3_599n, DAY)).toBe(29);
    expect(ageWindowsAt(10n * DAY, 10n * DAY + DAY * 30n, DAY)).toBe(30);
  });

  it("is zero before the first relay", () => {
    expect(ageWindowsAt(10n * DAY, 9n * DAY, DAY)).toBe(0);
  });
});

describe("shareAt", () => {
  it("reads a token never relayed as uncapped", () => {
    expect(shareAt({ firstRelayAt: 0n, at: 1_000n * DAY, windowSeconds: DAY, floorBps: 1_000n })).toBe(UNCAPPED_SHARE_BPS);
  });

  it("reads the token's age at the moment asked", () => {
    expect(shareAt({ firstRelayAt: 1n, at: 1n + DAY * 30n, windowSeconds: DAY, floorBps: 1n })).toBe(2_500n);
  });
});

describe("windowsToClear", () => {
  it("is zero when the current window covers the amount", () => {
    expect(windowsToClear({ owed: 5n, allowanceNow: 5n, windowAllowance: () => 0n, maximumWindows: 10 })).toBe(0);
  });

  it("counts the future windows that a stepping allowance needs", () => {
    const allowances = [10n, 10n, 10n];
    expect(windowsToClear({ owed: 25n, allowanceNow: 0n, windowAllowance: (windowsAhead) => allowances[windowsAhead - 1] ?? 0n, maximumWindows: 10 })).toBe(3);
  });

  it("is null when the windows within the limit never cover the amount", () => {
    expect(windowsToClear({ owed: 25n, allowanceNow: 0n, windowAllowance: () => 1n, maximumWindows: 10 })).toBeNull();
  });
});

describe("scheduledWindowAllowance", () => {
  const windowSeconds = DAY;
  const firstRelayAt = 1n;
  // Window 1 starts at day 30 (the first capped window): the token is 25% from then.
  const now = 29n * DAY + 3_600n;

  it("steps down with the age of the token at the start of each future window", () => {
    const allowance = scheduledWindowAllowance({ base: 10_000n, shrinking: false, firstRelayAt, floorBps: 1n, windowSeconds, now });
    expect(allowance(1, 0n)).toBe(UNCAPPED_WINDOW_ALLOWANCE);
    expect(allowance(2, 0n)).toBe(2_500n);
  });

  it("applies the floor of the mediator under the stepped share", () => {
    const allowance = scheduledWindowAllowance({ base: 10_000n, shrinking: false, firstRelayAt, floorBps: 3_000n, windowSeconds, now: 600n * DAY });
    expect(allowance(1, 0n)).toBe(3_000n);
  });

  it("lowers a native token's base by what was already paid", () => {
    const allowance = scheduledWindowAllowance({ base: 10_000n, shrinking: true, firstRelayAt, floorBps: 1n, windowSeconds, now: 100n * DAY });
    expect(allowance(1, 4_000n)).toBe(flatShareAllowance({ base: 6_000n, shareBps: 2_400n }));
  });

  it("keeps a bridged copy's base as it is", () => {
    const allowance = scheduledWindowAllowance({ base: 10_000n, shrinking: false, firstRelayAt, floorBps: 1n, windowSeconds, now: 100n * DAY });
    expect(allowance(1, 4_000n)).toBe(flatShareAllowance({ base: 10_000n, shareBps: 2_400n }));
  });
});

describe("flatShareAllowance", () => {
  it("rounds up to the next base unit", () => {
    expect(flatShareAllowance({ base: 1n, shareBps: 1_000n })).toBe(1n);
  });
});
