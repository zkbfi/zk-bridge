import { describe, expect, it, vi } from "vitest";
import { estimateWindowAllowance, MAXIMUM_PLAN_WINDOWS, planTransfer, releasableNow, type TransferPlanInput, type WindowAllowanceInput } from "../src/transfer-plan.js";

const UINT256_MAXIMUM = 2n ** 256n - 1n;
const input = (patch: Partial<TransferPlanInput>): TransferPlanInput => ({
  amount: 250n,
  allowanceNow: 0n,
  queuedAhead: 0n,
  base: 1_000n,
  shareBps: 1_000n,
  ...patch,
});

const pieceSum = (pieces: readonly { readonly amount: bigint }[]): bigint => pieces.reduce((sum, piece) => sum + piece.amount, 0n);

describe("releasableNow", () => {
  it("is the window's allowance when no queue waits", () => {
    expect(releasableNow({ allowanceNow: 100n, queuedAhead: 0n })).toBe(100n);
  });

  it("is zero while any queue waits, even when the window has allowance left: a new release queues whole", () => {
    expect(releasableNow({ allowanceNow: 100n, queuedAhead: 30n })).toBe(0n);
    expect(releasableNow({ allowanceNow: 100n, queuedAhead: 130n })).toBe(0n);
  });
});

describe("estimateWindowAllowance", () => {
  it("is the share of the base, rounded up to the next base unit", () => {
    expect(estimateWindowAllowance({ windowsAhead: 1, base: 1_000_001n, shareBps: 1_000n })).toBe(100_001n);
  });

  it("is zero when the base is zero", () => {
    expect(estimateWindowAllowance({ windowsAhead: 1, base: 0n, shareBps: 1_000n })).toBe(0n);
  });
});

describe("planTransfer", () => {
  it("has no plan when the amount fits what the window allows now", () => {
    expect(planTransfer(input({ amount: 100n, allowanceNow: 100n }))).toBeNull();
    expect(planTransfer(input({ amount: 40n, allowanceNow: 100n }))).toBeNull();
  });

  it("has no plan for an uncapped token (share zero), whatever the amount", () => {
    expect(planTransfer(input({ amount: 10n ** 30n, allowanceNow: 0n, shareBps: 0n }))).toBeNull();
  });

  it("has no plan for an amount of zero or less", () => {
    expect(planTransfer(input({ amount: 0n, allowanceNow: 0n }))).toBeNull();
  });

  it("has no plan for an uncapped token, whose allowance is the largest number", () => {
    expect(planTransfer(input({ amount: 10n ** 30n, allowanceNow: UINT256_MAXIMUM }))).toBeNull();
  });

  it("sends nothing now while a queue waits, though the window has allowance left: the whole amount queues", () => {
    const plan = planTransfer(input({ amount: 70n, allowanceNow: 100n, queuedAhead: 30n }));
    expect(plan?.arrivesNow).toBe(0n);
    expect(plan?.queuedRest).toBe(70n);
    expect(plan?.queuedAhead).toBe(30n);
  });

  it("with a queue ahead and allowance left, the first piece waits until the queue is paid", () => {
    // Queue 30 is paid today from 100, and 70 is left: the piece is sent once the queue clears, so it is today's piece.
    const plan = planTransfer(input({ amount: 150n, allowanceNow: 100n, queuedAhead: 30n, base: 1_000n, shareBps: 1_000n }));
    expect(plan?.arrivesNow).toBe(0n);
    expect(plan?.split.pieces).toEqual([
      { dayOffset: 0, amount: 70n },
      { dayOffset: 1, amount: 80n },
    ]);
  });

  it("pieces start in the window that clears the queue, here the second window", () => {
    // The queue 250 is paid 0 today, then 100, then 100, then the last 50 in window 3, which leaves 50 of that window.
    // The first piece is that 50 in window 3; the next window allows 100, so the second piece is 50 in window 4.
    const plan = planTransfer(input({ amount: 100n, allowanceNow: 0n, queuedAhead: 250n, base: 1_000n, shareBps: 1_000n }));
    expect(plan?.arrivesNow).toBe(0n);
    expect(plan?.split.pieces).toEqual([
      { dayOffset: 3, amount: 50n },
      { dayOffset: 4, amount: 50n },
    ]);
    expect(plan?.split.lastDayOffset).toBe(4);
  });

  it("sends nothing now when the queue ahead is larger than the window, and the whole amount queues", () => {
    const plan = planTransfer(input({ amount: 50n, allowanceNow: 100n, queuedAhead: 130n }));
    expect(plan?.arrivesNow).toBe(0n);
    expect(plan?.queuedRest).toBe(50n);
  });

  it("with zero allowance today, sends no piece today and starts the pieces tomorrow", () => {
    const plan = planTransfer(input({ amount: 250n, allowanceNow: 0n }));
    expect(plan?.arrivesNow).toBe(0n);
    expect(plan?.split.pieces).toEqual([
      { dayOffset: 1, amount: 100n },
      { dayOffset: 2, amount: 100n },
      { dayOffset: 3, amount: 50n },
    ]);
    expect(plan?.split.lastDayOffset).toBe(3);
  });

  it("splits an exact multiple of the daily allowance into equal whole pieces with nothing left over", () => {
    const plan = planTransfer(input({ amount: 300n, allowanceNow: 100n, base: 1_000n, shareBps: 1_000n }));
    expect(plan?.split.pieces).toEqual([
      { dayOffset: 0, amount: 100n },
      { dayOffset: 1, amount: 100n },
      { dayOffset: 2, amount: 100n },
    ]);
    expect(plan?.split.lastDayOffset).toBe(2);
  });

  it("rounds the daily allowance up, and the pieces still add up to the exact amount", () => {
    const amount = 250_000_003n;
    const plan = planTransfer(input({ amount, allowanceNow: 1n, base: 1_000_001n, shareBps: 1_000n }));
    expect(plan?.split.pace).toBe("steady");
    expect(plan?.split.pieces[1]?.amount).toBe(100_001n);
    expect(pieceSum(plan?.split.pieces ?? [])).toBe(amount);
  });

  it("gives the pieces of a queue ahead the window pays first: the queue takes the first part of each window", () => {
    const plan = planTransfer(input({ amount: 200n, allowanceNow: 100n, queuedAhead: 150n, base: 1_000n, shareBps: 1_000n }));
    // Today the queue pays 100 and nothing is left. Tomorrow the queue pays its last 50 and 50 is left for the amount.
    expect(plan?.arrivesNow).toBe(0n);
    expect(plan?.split.pieces).toEqual([
      { dayOffset: 1, amount: 50n },
      { dayOffset: 2, amount: 100n },
      { dayOffset: 3, amount: 50n },
    ]);
  });

  it("counts the windows until the whole queue and the amount are paid in full", () => {
    const plan = planTransfer(input({ amount: 250n, allowanceNow: 100n, base: 1_000n, shareBps: 1_000n }));
    // 100 today, 100 tomorrow, 100 the day after: 300 is more than 250, so the last window is day 2.
    expect(plan?.windowsToPaidInFull).toBe(2);
  });

  it("gives no time to pay in full when no window allows anything, and no pieces", () => {
    const plan = planTransfer(input({ amount: 250n, allowanceNow: 0n, base: 0n }));
    expect(plan?.windowsToPaidInFull).toBeNull();
    expect(plan?.split.pace).toBe("none");
    expect(plan?.split.pieces).toEqual([]);
    expect(plan?.split.lastDayOffset).toBeNull();
  });

  it("marks a very large amount as too long to plan, with no pieces listed", () => {
    const plan = planTransfer(input({ amount: 10n ** 30n, allowanceNow: 100n, base: 1_000n, shareBps: 1_000n }));
    expect(plan?.split.pace).toBe("too-long");
    expect(plan?.split.pieces).toEqual([]);
    expect(plan?.windowsToPaidInFull).toBeNull();
    expect(plan?.arrivesNow).toBe(100n);
  });

  it("keeps the whole amount in the pieces for an amount of about a thousand windows", () => {
    const amount = 100_000n * 1_000n;
    const plan = planTransfer(input({ amount, allowanceNow: 0n, base: 1_000_000n, shareBps: 1_000n }));
    expect(plan?.split.pace).toBe("steady");
    expect(pieceSum(plan?.split.pieces ?? [])).toBe(amount);
    expect(plan?.split.lastDayOffset).toBe(1_000);
  });

  it("asks the window allowance for each future window, and uses its numbers in place of the estimate", () => {
    const windowAllowance = vi.fn((window: { readonly windowsAhead: number }) => (window.windowsAhead === 1 ? 50n : 0n));
    const plan = planTransfer(input({ amount: 120n, allowanceNow: 0n, base: 7n, shareBps: 3n, windowAllowance }));
    expect(windowAllowance).toHaveBeenCalledWith({ windowsAhead: 1, base: 7n, shareBps: 3n });
    // The window after today allows 50, then nothing: 70 is never paid, so no pieces are listed for a plan that cannot finish.
    expect(plan?.split.pace).toBe("too-long");
    expect(plan?.split.pieces).toEqual([]);
    expect(plan?.arrivesNow).toBe(0n);
  });

  it("never looks past the maximum number of windows", () => {
    const windowAllowance = vi.fn((_window: WindowAllowanceInput) => 1n);
    planTransfer(input({ amount: 10n ** 9n, allowanceNow: 0n, windowAllowance }));
    const largest = Math.max(...windowAllowance.mock.calls.map((call) => call[0].windowsAhead));
    expect(largest).toBe(MAXIMUM_PLAN_WINDOWS);
  });
});
