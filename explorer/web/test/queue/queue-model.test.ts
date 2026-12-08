import { describe, expect, it } from "vitest";
import { boundSentence, queuedDoneLine, queuedFailedLine, queuedLine, queueView, sendNotice, shareText, waitOf, waitPhrase, windowName } from "../../src/queue/queue-model";
import type { QueueReading } from "../../src/queue/queue-port";

const DAY = 86_400n;
const TOKEN = { symbol: "USDC", decimals: 6 };
const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;
const reading = (patch: Partial<QueueReading> = {}): QueueReading => ({
  chainId: 369,
  token: "0x00000000000000000000000000000000000000aa",
  length: 0n,
  head: 0n,
  total: 0n,
  allowanceNow: usdc(100),
  base: usdc(1_000),
  isCopy: false,
  shareBps: 1_000n,
  floorBps: 1_000n,
  firstRelayAt: MATURE_FIRST_RELAY,
  windowSeconds: DAY,
  ...patch,
});
const NOW = 10 * 86_400 + 3_600;
/** A token relayed 600 windows before NOW: capped at the schedule's floor (10%), the phase these fixtures model. */
const MATURE_FIRST_RELAY = BigInt(NOW) - 600n * DAY;

describe("the words of the bound", () => {
  it("names the window and the share", () => {
    expect(windowName(86_400n)).toBe("day");
    expect(windowName(172_800n)).toBe("2 days");
    expect(windowName(3_600n)).toBe("hour");
    expect(windowName(21_600n)).toBe("6 hours");
    expect(windowName(60n)).toBe("minute");
    expect(windowName(2_700n)).toBe("45 minutes");
    expect(windowName(45n)).toBe("45 seconds");
    expect(shareText(1_000n)).toBe("10%");
    expect(shareText(250n)).toBe("2.5%");
  });

  it("says what the bound is, in the words of a reader", () => {
    expect(boundSentence(reading())).toBe("The bridge lets out at most 10% of a token per day. A release that is larger waits in a queue and is paid as each window passes. Nothing is lost, and anyone can pay the queue.");
  });
});

describe("the expected wait", () => {
  it("is read from the queue as it is now", () => {
    expect(waitOf(reading(), usdc(50), NOW)).toEqual({ kind: "now" });
    expect(waitOf(reading(), usdc(150), NOW)).toMatchObject({ kind: "later" });
    // A copy keeps its base, a native token's falls: the same amounts need no fewer windows on the copy.
    const native = waitOf(reading({ allowanceNow: 0n }), usdc(250), NOW);
    const copy = waitOf(reading({ allowanceNow: 0n, isCopy: true }), usdc(250), NOW);
    expect(native).toMatchObject({ kind: "later", seconds: 82_800 + 2 * 86_400 });
    expect(copy).toMatchObject({ kind: "later", seconds: 82_800 + 2 * 86_400 });
  });

  it("is a phrase for each case", () => {
    expect(waitPhrase({ kind: "now" })).toBe("the current window allows it now, and anyone can release it");
    expect(waitPhrase({ kind: "unknown" })).toBe("the bound allows nothing right now, so no time can be given");
    expect(waitPhrase({ kind: "later", seconds: 3 * 86_400, latestSeconds: 5 * 86_400 })).toBe("expected in about 3 days (up to about 5 days if recent deposits are still counting in)");
    expect(waitPhrase({ kind: "later", seconds: 3 * 86_400, latestSeconds: 3 * 86_400 })).toBe("expected in about 3 days");
  });
});

describe("the line on the message page", () => {
  const facts = { value: usdc(100), remaining: usdc(60), token: TOKEN, withCall: false, wait: null, bounded: false } as const;
  it("says how much is paid and when the rest is expected", () => {
    expect(queuedLine({ ...facts, wait: { kind: "later", seconds: 3 * 86_400, latestSeconds: 3 * 86_400 } })).toBe("Queued: 40 USDC of 100 USDC paid, expected in about 3 days.");
  });
  it("says counted, not paid, for a release with a call, and at most when the entries ahead are only bounded", () => {
    expect(queuedLine({ ...facts, withCall: true, bounded: true, wait: { kind: "later", seconds: 86_400, latestSeconds: 86_400 } })).toBe("Queued: 40 USDC of 100 USDC counted, expected within about 24 hours (the queue is too long to add up entry by entry, so this is an upper bound).");
  });
  it("gives no time before it is read, and none bounded when the wait is now", () => {
    expect(queuedLine(facts)).toBe("Queued: 40 USDC of 100 USDC paid.");
    expect(queuedLine({ ...facts, bounded: true, wait: { kind: "now" } })).toBe("Queued: 40 USDC of 100 USDC paid, the current window allows it now, and anyone can release it.");
  });
  it("has a line for an entry that was paid and one that the token refused", () => {
    expect(queuedDoneLine(usdc(100), TOKEN)).toBe("Queued, then paid in full: 100 USDC.");
    expect(queuedFailedLine).toContain("the token refused the payout");
  });
});

describe("the notice before a send", () => {
  const input = { token: TOKEN, destination: "PulseChain", now: NOW };
  it("is null when the release would be paid at once", () => {
    expect(sendNotice({ ...input, amount: usdc(100), reading: reading() })).toBeNull();
  });
  it("says that a larger transfer queues, with the wait, and that the send is still allowed", () => {
    const text = sendNotice({ ...input, amount: usdc(150), reading: reading() }) as string;
    expect(text).toContain("PulseChain lets out at most 100 USDC right now, and this transfer is larger.");
    expect(text).toContain("The part above the limit waits in a queue on PulseChain; expected in about");
    expect(text).toContain("You can still send.");
  });
  it("says that it queues behind the releases that already wait", () => {
    const one = sendNotice({ ...input, amount: usdc(10), reading: reading({ length: 1n, total: usdc(500) }) }) as string;
    expect(one).toContain("1 release is already waiting on PulseChain (500 USDC in total), and yours would queue behind it.");
    const many = sendNotice({ ...input, amount: usdc(10), reading: reading({ length: 3n, total: usdc(500) }) }) as string;
    expect(many).toContain("3 releases are already waiting on PulseChain (500 USDC in total), and yours would queue behind them.");
  });
});

describe("the queue view of Explore", () => {
  it("shows the entries, what they owe, the first place, the allowance and the expected clearance", () => {
    const view = queueView(reading({ length: 2n, head: 7n, total: usdc(450), allowanceNow: 0n }), TOKEN, NOW);
    expect(view).toMatchObject({ entries: "2", total: "450 USDC", head: "place 7", allowance: "0 USDC" });
    expect(view.clearance).toMatch(/^expected in about \d+ days/);
  });
  it("says that nothing waits for an empty queue", () => {
    expect(queueView(reading(), TOKEN, NOW)).toMatchObject({ entries: "0", head: "—", clearance: "nothing waits" });
  });
});
