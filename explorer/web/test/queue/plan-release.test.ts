import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { FIXTURE_PAIR } from "@terminal/data/fixtures";
import { tokenMediatorAbi } from "@zk-bridge/shared";
import { entriesToPay, planReleaseParked, planReleaseQueued } from "../../src/queue/plan-release";
import { MAXIMUM_ENTRIES_READ } from "../../src/queue/queue-port";

const token = "0x00000000000000000000000000000000000000aa";

describe("entriesToPay", () => {
  it("pays up to and including the entry of the page", () => {
    expect(entriesToPay(10n, 10n)).toBe(1n);
    expect(entriesToPay(10n, 13n)).toBe(4n);
  });
  it("pays at most the entries that one call reads, and at least one", () => {
    expect(entriesToPay(0n, 1_000n)).toBe(BigInt(MAXIMUM_ENTRIES_READ));
    expect(entriesToPay(10n, 2n)).toBe(1n);
  });
});

describe("planReleaseQueued", () => {
  const step = planReleaseQueued({ chain: FIXTURE_PAIR.second, token, symbol: "USDC", maxEntries: 3n });

  it("calls releaseQueued(token, maxEntries) on the mediator of the chain, with no value", () => {
    expect(step.plan.to.toLowerCase()).toBe(FIXTURE_PAIR.second.contracts.tokenMediator.toLowerCase());
    expect(step.plan.value).toBe(0n);
    expect(step.plan.functionName).toBe("releaseQueued");
    expect(step.plan.functionSignature).toBe("releaseQueued(address,uint256)");
    const decoded = decodeFunctionData({ abi: tokenMediatorAbi, data: step.plan.data });
    expect(decoded.functionName).toBe("releaseQueued");
    expect(decoded.args).toEqual([getAddress(token), 3n]);
  });

  it("tells the reviewer what it pays, and that a call needs its gas", () => {
    expect(step.plan.title).toBe(`Pay the USDC queue on ${FIXTURE_PAIR.second.name}`);
    expect(step.plan.arguments.map((argument) => argument.name)).toEqual(["token", "maxEntries"]);
    expect(step.plan.notes.join(" ")).toContain("at most 3");
    expect(step.plan.notes.join(" ")).toContain("the gas that its sender gave it");
    expect(step.disclosure.feesApplyTo).toBe("this-transaction");
  });
});

describe("planReleaseParked", () => {
  it("calls releaseParked(token, index) on the mediator, with no value, and names only the recipient's payout", () => {
    const step = planReleaseParked({ chain: FIXTURE_PAIR.second, token: "0x00000000000000000000000000000000000000aa", symbol: "zUSDC", queueIndex: 7n });
    expect(step.plan.functionName).toBe("releaseParked");
    expect(step.plan.functionSignature).toBe("releaseParked(address,uint256)");
    expect(step.plan.value).toBe(0n);
    expect(step.plan.title).toContain("Try again for a parked zUSDC payout");
    expect(step.plan.notes.join(" ")).toContain("to its recipient, and no one else");
  });
});
