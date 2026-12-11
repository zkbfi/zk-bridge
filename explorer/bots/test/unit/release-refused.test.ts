import { encodeErrorResult } from "viem";
import { describe, expect, it } from "vitest";
import { tokenMediatorAbi } from "@zk-bridge/shared";
import { isReleaseRefusedReason, simulationSkip } from "../../src/runner/delivery.ts";

const MESSAGE = `0x${"ab".repeat(32)}` as const;
const refusal = encodeErrorResult({
  abi: tokenMediatorAbi,
  errorName: "ReleaseRefused",
  args: ["0x00000000000000000000000000000000000000aa", "0x00000000000000000000000000000000000000cc", 5n],
});

describe("a refused native release", () => {
  it("recognizes the ReleaseRefused revert by its name and by its selector from the ABI", () => {
    expect(isReleaseRefusedReason("execution reverted: ReleaseRefused")).toBe(true);
    expect(isReleaseRefusedReason(`execution reverted (revert data ${refusal.slice(0, 10)})`)).toBe(true);
  });

  it("does not take another revert for a refusal", () => {
    const other = encodeErrorResult({ abi: tokenMediatorAbi, errorName: "NotParked", args: ["0x00000000000000000000000000000000000000aa", 1n] });
    expect(isReleaseRefusedReason(`execution reverted (revert data ${other.slice(0, 10)})`)).toBe(false);
    expect(isReleaseRefusedReason("execution reverted: AlreadyDelivered")).toBe(false);
  });

  it("skips the item as release-refused (waits, not a fault), and any other revert as simulation-reverted", () => {
    expect(simulationSkip(MESSAGE, `reverted (revert data ${refusal.slice(0, 10)})`)).toEqual({
      status: "skipped",
      messageId: MESSAGE,
      reason: "release-refused",
      detail: `reverted (revert data ${refusal.slice(0, 10)})`,
    });
    expect(simulationSkip(MESSAGE, "execution reverted: Other").reason).toBe("simulation-reverted");
  });
});
