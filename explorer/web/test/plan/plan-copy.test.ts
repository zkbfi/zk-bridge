import type { TransferPlan } from "@zkb/data";
import { describe, expect, it } from "vitest";
import { canStartSplit, dayLabel, dueLine, LISTED_PIECE_LIMIT, pieceRows, planStatusLine, resumeHeading, sendAtOnceLines, splitLines, windowCount, type PlanCopyInput } from "../../src/plan/plan-copy";
import type { QueueReading } from "../../src/queue/queue-port";
import type { StoredPlan } from "../../src/plan/plan-store";

const DAY = 86_400;
const TOKEN = { symbol: "zUSDC", decimals: 6 };
const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;
const DAY_SECONDS = 86_400n;
const NOW = 10 * 86_400 + 3_600;
const reading = (patch: Partial<QueueReading> = {}): QueueReading => ({
  chainId: 369,
  token: "0x00000000000000000000000000000000000000aa",
  length: 0n,
  head: 0n,
  total: 0n,
  allowanceNow: usdc(100),
  base: usdc(1_000),
  isCopy: true,
  shareBps: 1_000n,
  floorBps: 1_000n,
  firstRelayAt: BigInt(NOW) - 600n * DAY_SECONDS,
  windowSeconds: DAY_SECONDS,
  ...patch,
});

const planOf = (patch: Partial<TransferPlan> = {}): TransferPlan => ({
  amount: usdc(250),
  arrivesNow: usdc(100),
  queuedRest: usdc(150),
  queuedAhead: 0n,
  windowsToPaidInFull: 2,
  split: {
    pace: "steady",
    pieces: [
      { dayOffset: 0, amount: usdc(100) },
      { dayOffset: 1, amount: usdc(100) },
      { dayOffset: 2, amount: usdc(50) },
    ],
    lastDayOffset: 2,
  },
  ...patch,
});

const copyOf = (patch: Partial<PlanCopyInput> = {}): PlanCopyInput => ({ plan: planOf(), token: TOKEN, destinationName: "PulseChain testnet", queueEntries: 0, windowSeconds: DAY, ...patch });

describe("windowCount", () => {
  it("names a day window as days, and any other window as windows, singular and plural", () => {
    expect(windowCount(1, DAY)).toBe("1 day");
    expect(windowCount(3, DAY)).toBe("3 days");
    expect(windowCount(1, 3_600)).toBe("1 window");
    expect(windowCount(2, 3_600)).toBe("2 windows");
  });
});

describe("dayLabel", () => {
  it("says today for the current window and the count for later ones", () => {
    expect(dayLabel(0, DAY)).toBe("Today");
    expect(dayLabel(2, DAY)).toBe("In 2 days");
  });
});

describe("sendAtOnceLines", () => {
  it("says what arrives now, what waits, when the rest is expected, and that nothing needs doing", () => {
    const lines = sendAtOnceLines(copyOf());
    expect(lines).toEqual([
      "100 zUSDC arrives on PulseChain testnet now.",
      "150 zUSDC waits in the queue on PulseChain testnet.",
      "The queue is expected to pay the rest in at least 2 days. It can take longer when many tokens arrived in the last 7 days.",
      "A runner pays the queue each window, so you do not need to do anything. The queued part cannot be cancelled.",
    ]);
  });

  it("says when nothing arrives now, without repeating the queue (the status line names it)", () => {
    const lines = sendAtOnceLines(copyOf({ plan: planOf({ arrivesNow: 0n, queuedAhead: usdc(40) }), queueEntries: 1 }));
    expect(lines[0]).toBe("Nothing arrives on PulseChain testnet now.");
    expect(lines).toHaveLength(4);
    expect(lines.join(" ")).not.toContain("already");
  });

  it("says that the destination releases nothing when the window allows nothing, in this window when the window is not a day", () => {
    expect(planStatusLine({ destinationName: "PulseChain testnet", token: TOKEN, reading: reading({ allowanceNow: 0n }), now: NOW })).toBe("PulseChain testnet can release nothing today (this token: 10% per day, at the floor).");
    expect(planStatusLine({ destinationName: "PulseChain testnet", token: TOKEN, reading: reading({ allowanceNow: 0n, windowSeconds: 3_600n }), now: NOW })).toMatch(/^PulseChain testnet can release nothing in this window \(this token: /);
  });

  it("names the releases ahead in the status line, in the singular and the plural", () => {
    const one = planStatusLine({ destinationName: "PulseChain testnet", token: TOKEN, reading: reading({ length: 1n, total: usdc(40) }), now: NOW });
    expect(one).toBe("1 release already waits on PulseChain testnet (40 zUSDC in total), so yours would wait behind it (this token: 10% per day, at the floor).");
    const many = planStatusLine({ destinationName: "PulseChain testnet", token: TOKEN, reading: reading({ length: 3n, total: usdc(40) }), now: NOW });
    expect(many).toBe("3 releases already wait on PulseChain testnet (40 zUSDC in total), so yours would wait behind them (this token: 10% per day, at the floor).");
  });

  it("says what the destination can release now, with this token's share and next step", () => {
    const stepping = planStatusLine({ destinationName: "PulseChain testnet", token: TOKEN, reading: reading({ allowanceNow: usdc(1_240), shareBps: 2_500n, firstRelayAt: BigInt(NOW) - 40n * DAY_SECONDS }), now: NOW });
    expect(stepping).toBe("PulseChain testnet can release 1,240 zUSDC today (this token: 25% per day, 24% from 2 March 1970).");
    const none = planStatusLine({ destinationName: "PulseChain testnet", token: TOKEN, reading: reading({ allowanceNow: 0n }), now: NOW });
    expect(none).toBe("PulseChain testnet can release nothing today (this token: 10% per day, at the floor).");
  });

  it("gives no time when no window allows anything", () => {
    const lines = sendAtOnceLines(copyOf({ plan: planOf({ windowsToPaidInFull: null }) }));
    expect(lines[2]).toBe("No time can be given: the bound allows nothing in the windows that come, so no estimate is possible.");
  });
});

describe("splitLines", () => {
  it("says how many pieces there are, one each window, and when the last is due", () => {
    expect(splitLines(copyOf())).toEqual([
      "Send it in 3 pieces, one each window. Each piece arrives whole, and the rest stays in your wallet until its turn.",
      "The last piece is due in at least 2 days. Later windows may allow less when many tokens arrived in the last 7 days.",
    ]);
  });

  it("says that no piece is sent while a queue waits, and names the window that clears it", () => {
    const lines = splitLines(copyOf({ plan: planOf({ queuedAhead: usdc(40) }) }));
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("A queue waits on PulseChain testnet, so no piece is sent until it is paid. The first piece follows the window that clears it.");
  });

  it("says singular for one piece", () => {
    const lines = splitLines(copyOf({ plan: planOf({ split: { pace: "steady", pieces: [{ dayOffset: 0, amount: usdc(1) }], lastDayOffset: 0 } }) }));
    expect(lines[0]).toMatch(/^Send it in 1 piece,/);
  });

  it("says that nothing can be split when no window allows anything", () => {
    expect(splitLines(copyOf({ plan: planOf({ split: { pace: "none", pieces: [], lastDayOffset: null } }) }))).toEqual([
      "PulseChain testnet lets out nothing in the windows that come, so no plan of pieces can be made. The queue still pays each window when the bound allows something.",
    ]);
  });

  it("says that a plan too long to list has no pieces", () => {
    expect(splitLines(copyOf({ plan: planOf({ split: { pace: "too-long", pieces: [], lastDayOffset: null } }) }))).toEqual([
      "This amount would need more windows than the planner looks ahead at the current share, so no full plan is listed.",
    ]);
  });
});

describe("pieceRows", () => {
  it("lists every piece with its day when there are few", () => {
    expect(pieceRows(planOf().split.pieces, TOKEN, DAY)).toEqual(["Today: 100 zUSDC", "In 1 day: 100 zUSDC", "In 2 days: 50 zUSDC"]);
  });

  it("lists the first pieces and counts the rest when there are many", () => {
    const pieces = Array.from({ length: LISTED_PIECE_LIMIT + 2 }, (_, index) => ({ dayOffset: index, amount: usdc(1) }));
    const rows = pieceRows(pieces, TOKEN, DAY);
    expect(rows).toHaveLength(LISTED_PIECE_LIMIT + 1);
    expect(rows[LISTED_PIECE_LIMIT]).toBe("and 2 more");
  });
});

describe("resumeHeading and dueLine", () => {
  const stored: StoredPlan = { key: "k", tokenAddress: "0x1", symbol: "zUSDC", decimals: 6, destinationChainId: 943, amount: "1", windowSeconds: DAY, createdAt: 0, pieces: [{ dayOffset: 0, amount: "1" }], sentCount: 0 };

  it("says how many pieces are sent, in the singular for one", () => {
    expect(resumeHeading(stored)).toBe("Your plan for zUSDC: 0 of 1 piece sent.");
    expect(resumeHeading({ ...stored, pieces: [...stored.pieces, { dayOffset: 1, amount: "1" }], sentCount: 1 })).toBe("Your plan for zUSDC: 1 of 2 pieces sent.");
  });

  it("says when the next piece is due, or that every piece is sent", () => {
    expect(dueLine(null, DAY)).toBe("Every piece is marked as sent.");
    expect(dueLine({ piece: { dayOffset: 0, amount: "1" }, dueNow: true, windowsUntilDue: 0 }, DAY)).toBe("The next piece is due now.");
    expect(dueLine({ piece: { dayOffset: 2, amount: "1" }, dueNow: false, windowsUntilDue: 2 }, DAY)).toBe("The next piece is due in at least 2 days. It can take longer when many tokens arrived in the last 7 days.");
  });
});

describe("canStartSplit", () => {
  it("allows a plan only when the windows let every piece out", () => {
    expect(canStartSplit(planOf().split)).toBe(true);
    expect(canStartSplit({ pace: "none", pieces: [], lastDayOffset: null })).toBe(false);
    expect(canStartSplit({ pace: "too-long", pieces: [], lastDayOffset: null })).toBe(false);
  });
});
