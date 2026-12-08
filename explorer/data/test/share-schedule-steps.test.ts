import { describe, expect, it } from "vitest";
import { cappedFromAt, nextStepOf } from "../src/share-schedule.js";

const WINDOW = 86_400n;
const FIRST_RELAY = 1_000_000n;
/** The moment that is `age` whole windows after the first relay. */
const atAge = (age: number): bigint => FIRST_RELAY + BigInt(age) * WINDOW;

describe("when a token becomes capped", () => {
  it("is 30 windows after the first relay", () => {
    expect(cappedFromAt({ firstRelayAt: FIRST_RELAY, windowSeconds: WINDOW })).toBe(FIRST_RELAY + 30n * WINDOW);
  });

  it("is null for a token never relayed, since its count has not started", () => {
    expect(cappedFromAt({ firstRelayAt: 0n, windowSeconds: WINDOW })).toBeNull();
  });
});

describe("the next step down of a capped token", () => {
  const next = (age: number, floorBps = 1_000n) => nextStepOf({ firstRelayAt: FIRST_RELAY, at: atAge(age), windowSeconds: WINDOW, floorBps });

  it("is null while the token is young, and for a token never relayed", () => {
    expect(next(5)).toBeNull();
    expect(nextStepOf({ firstRelayAt: 0n, at: atAge(200), windowSeconds: WINDOW, floorBps: 1_000n })).toBeNull();
  });

  it("is day 90 for a token in the 25% phase, and its share there is 24%", () => {
    expect(next(40)).toEqual({ at: atAge(90), shareBps: 2_400n });
    expect(next(89)).toEqual({ at: atAge(90), shareBps: 2_400n });
  });

  it("is the next 30-window step after day 90, one point lower each time", () => {
    expect(next(90)).toEqual({ at: atAge(120), shareBps: 2_300n });
    expect(next(119)).toEqual({ at: atAge(120), shareBps: 2_300n });
    expect(next(120)).toEqual({ at: atAge(150), shareBps: 2_200n });
  });

  it("is null at the floor (10% from 510 windows), where the share does not fall further", () => {
    expect(next(510)).toBeNull();
    expect(next(700)).toBeNull();
  });

  it("is null when the mediator's floor already holds the share", () => {
    expect(next(90, 2_400n)).toBeNull();
  });
});
