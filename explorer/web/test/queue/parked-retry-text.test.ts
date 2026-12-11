import { describe, expect, it } from "vitest";
import { parkedRetryBlockedText } from "../../src/queue/queue-model";

describe("parkedRetryBlockedText", () => {
  it("returns no words when the retry would pay", () => {
    expect(parkedRetryBlockedText({ kind: "pays" })).toBeNull();
  });

  it("says the token still refuses, and that the entry stays owed, when it reverts with ReleaseRefused", () => {
    expect(parkedRetryBlockedText({ kind: "refused", errorName: "ReleaseRefused" })).toBe(
      "The token still refuses this payout, so a retry would revert now. The entry stays parked and owed to the receiver. Try again later.",
    );
  });

  it("says the entry is no longer parked for NotParked", () => {
    expect(parkedRetryBlockedText({ kind: "refused", errorName: "NotParked" })).toBe("This entry is no longer parked. Nothing was sent.");
  });

  it("names any other revert, and says nothing was sent", () => {
    expect(parkedRetryBlockedText({ kind: "refused", errorName: "Paused" })).toBe("A retry would revert (Paused), so nothing was sent. The entry stays parked.");
  });

  it("says the chain did not answer when the check is unreadable", () => {
    expect(parkedRetryBlockedText({ kind: "unreadable" })).toBe("The chain did not answer the check, so nothing was sent. Try again later.");
  });
});
