import { describe, expect, it } from "vitest";
import { boundLineOf, boundPlanFor, arrivesNowChoiceOf, reviewWaitOf, type BoundSentenceInput } from "../../src/plan/bound-line";
import type { QueueReading } from "../../src/queue/queue-port";

const DAY = 86_400;
// Six hundred days after the first relay: the token is at its 10% floor, so every future window allows 100 USDC of 1,000.
const NOW = 600 * DAY + 3_600;
const TOKEN = { symbol: "USDC", decimals: 6 };
const DESTINATION = "Test chain";
const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;

/** A capped token on a copy: 10% of a 1,000 USDC base per day, with 100 USDC allowed now and nothing queued. */
const reading = (patch: Partial<QueueReading> = {}): QueueReading => ({
  chainId: 2,
  token: "0x0000000000000000000000000000000000000001",
  length: 0n,
  head: 0n,
  total: 0n,
  allowanceNow: usdc(100),
  base: usdc(1_000),
  isCopy: true,
  shareBps: 1_000n,
  floorBps: 1_000n,
  firstRelayAt: 1n,
  windowSeconds: BigInt(DAY),
  ...patch,
});

/** The planner's line for an amount on a reading, the way the Bridge screen builds it. */
const lineFor = (amount: bigint, queue: QueueReading, withCall = false) => {
  const plan = boundPlanFor({ amount, reading: queue, now: NOW, withCall });
  return boundLineOf({ plan, token: TOKEN, destinationName: DESTINATION, windowSeconds: DAY, withCall });
};

describe("the line under the amount", () => {
  it("shows nothing for an uncapped (young) token, however large the amount", () => {
    const young = reading({ shareBps: 0n, firstRelayAt: 0n });
    expect(boundPlanFor({ amount: usdc(250), reading: young, now: NOW, withCall: false })).toBeNull();
    expect(lineFor(usdc(250), young)).toBeNull();
  });

  it("shows nothing when the amount fits what arrives now", () => {
    expect(lineFor(usdc(50), reading())).toBeNull();
    expect(lineFor(usdc(100), reading())).toBeNull();
  });

  it("shows nothing with no amount, no reading (no bound) or a zero amount", () => {
    expect(boundPlanFor({ amount: null, reading: reading(), now: NOW, withCall: false })).toBeNull();
    expect(boundPlanFor({ amount: usdc(250), reading: null, now: NOW, withCall: false })).toBeNull();
    expect(lineFor(0n, reading())).toBeNull();
  });

  it("says what arrives now and what waits, when part of the amount waits", () => {
    expect(lineFor(usdc(250), reading())).toBe("Arrives now: up to 100 USDC, if nobody else sends first. The rest, 150 USDC, waits in line. It arrives in at least 2 days. It can take longer when many tokens arrived in the last 7 days.");
  });

  it("gives no time when the wait is longer than the planner looks ahead (3,650 windows)", () => {
    // 100 USDC a day pays 400,000 USDC in 4,000 days: past the planner's 3,650-window horizon.
    expect(lineFor(usdc(400_000), reading())).toBe("Arrives now: up to 100 USDC, if nobody else sends first. The rest, 399,900 USDC, waits in line. No time can be given: the bound allows nothing in the windows that come.");
  });

  it("says the whole amount waits behind what is already in line", () => {
    expect(lineFor(usdc(50), reading({ total: usdc(80), length: 2n }))).toBe("The whole 50 USDC waits behind 80 USDC already in line on Test chain. It arrives in at least 1 day. It can take longer when many tokens arrived in the last 7 days.");
  });

  it("says the whole amount waits when this window lets out nothing", () => {
    expect(lineFor(usdc(50), reading({ allowanceNow: 0n }))).toBe("Nothing arrives now on Test chain: this window lets out nothing. The whole 50 USDC waits in line. It arrives in at least 1 day. It can take longer when many tokens arrived in the last 7 days.");
  });

  it("says the queue can clear in this window when the queue and the amount fit its allowance", () => {
    expect(lineFor(usdc(50), reading({ total: usdc(40), length: 1n }))).toBe("The whole 50 USDC waits behind 40 USDC already in line on Test chain. It can be paid in full in this window, when a runner pays the queue.");
  });

  it("says the whole amount waits, not in parts, when a transfer carries a call", () => {
    expect(lineFor(usdc(250), reading(), true)).toBe("This transfer carries a call, so all 250 USDC waits in line on Test chain until one window can pay it whole. It arrives in at least 2 days. It can take longer when many tokens arrived in the last 7 days.");
  });

  it("shows nothing for a call transfer that fits what arrives now", () => {
    expect(lineFor(usdc(50), reading(), true)).toBeNull();
  });
});

describe("Max and Arrives now", () => {
  it("offers Arrives now at what the window lets out, when the balance is above it", () => {
    const queue = reading();
    expect(boundPlanFor({ amount: usdc(250), reading: queue, now: NOW, withCall: false })).not.toBeNull();
    expect(arrivesNowChoiceOf({ reading: queue, withCall: false })).toBe(usdc(100));
  });

  it("offers no Arrives now while a queue waits, or for a call transfer", () => {
    expect(arrivesNowChoiceOf({ reading: reading({ total: usdc(40), length: 1n }), withCall: false })).toBeNull();
    expect(arrivesNowChoiceOf({ reading: reading(), withCall: true })).toBeNull();
    expect(arrivesNowChoiceOf({ reading: null, withCall: false })).toBeNull();
  });

  it("gives no bound for a balance that fits, so Max keeps its normal colour", () => {
    expect(boundPlanFor({ amount: usdc(60), reading: reading(), now: NOW, withCall: false })).toBeNull();
  });
});

describe("the review line", () => {
  const sentence = (patch: Partial<BoundSentenceInput> & { readonly amount: bigint; readonly queue: QueueReading }): string | null => {
    const plan = boundPlanFor({ amount: patch.amount, reading: patch.queue, now: NOW, withCall: patch.withCall ?? false });
    return reviewWaitOf({ plan, token: TOKEN, destinationName: DESTINATION, windowSeconds: DAY, withCall: patch.withCall ?? false });
  };

  it("states the amount that waits, the days, and who pays it", () => {
    expect(sentence({ amount: usdc(250), queue: reading() })).toBe("150 USDC waits in line on Test chain. It arrives in at least 2 days. It can take longer when many tokens arrived in the last 7 days. A runner pays the queue each window, and anyone can trigger the payout.");
  });

  it("names what is already in line when the whole amount waits behind it", () => {
    expect(sentence({ amount: usdc(50), queue: reading({ total: usdc(80), length: 2n }) })).toBe("50 USDC waits in line on Test chain, behind 80 USDC already in line. It arrives in at least 1 day. It can take longer when many tokens arrived in the last 7 days. A runner pays the queue each window, and anyone can trigger the payout.");
  });

  it("says a call transfer waits whole", () => {
    expect(sentence({ amount: usdc(250), queue: reading(), withCall: true })).toBe("250 USDC waits in line on Test chain, whole, because this transfer carries a call. It arrives in at least 2 days. It can take longer when many tokens arrived in the last 7 days. A runner pays the queue each window, and anyone can trigger the payout.");
  });

  it("shows nothing when nothing waits", () => {
    expect(sentence({ amount: usdc(50), queue: reading() })).toBeNull();
    expect(sentence({ amount: usdc(250), queue: reading({ shareBps: 0n, firstRelayAt: 0n }) })).toBeNull();
  });
});
