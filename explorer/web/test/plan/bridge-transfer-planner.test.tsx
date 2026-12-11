import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_NOW, FIXTURE_PAIR, FIXTURE_TOKENS } from "@terminal/data/fixtures";
import type { BridgeQuery } from "../../src/app/route";
import { BridgeTransferPlanner } from "../../src/plan/BridgeTransferPlanner";
import { planKeyOf, PLAN_STORAGE_KEY, saveStoredPlan, storedPlanOf } from "../../src/plan/plan-store";
import { renderWithServices } from "../views/support";

const DAY = 86_400;
const CHAIN = FIXTURE_PAIR.second.chainId;
const USDC = FIXTURE_TOKENS[0]!;
const ZUSDC = FIXTURE_TOKENS[1]!;
const destination = { chainId: CHAIN, name: FIXTURE_PAIR.second.name };

afterEach(() => {
  window.localStorage.removeItem(PLAN_STORAGE_KEY);
});

describe("the planner on the Bridge screen", () => {
  it("writes a piece of a kept plan into the amount field, and keeps the rest of the form", async () => {
    const user = userEvent.setup();
    const write = vi.fn<(next: BridgeQuery) => void>();
    const stored = storedPlanOf({ tokenAddress: ZUSDC.address, symbol: "zUSDC", decimals: 6, destinationChainId: CHAIN, amount: 250_000_000n, pieces: [{ dayOffset: 0, amount: 100_000_000n }], windowSeconds: DAY, now: FIXTURE_NOW });
    saveStoredPlan(window.localStorage, stored, FIXTURE_NOW);
    renderWithServices(<BridgeTransferPlanner token={USDC} amount={null} tokens={FIXTURE_TOKENS} destination={destination} form={{ token: "side:x", receiver: "0x1" }} write={write} />, { queue: { reading: async () => null, entry: async () => null, parkedTotal: async () => 0n, parkedEntry: async () => null, parked: async () => null, checkParkedRetry: async () => ({ kind: "unreadable" as const }), } });
    await user.click(await screen.findByTestId("plan-use-piece"));
    expect(write).toHaveBeenCalledWith({ token: "side:x", receiver: "0x1", amount: "100" });
    expect(planKeyOf({ tokenAddress: ZUSDC.address, destinationChainId: CHAIN })).toBe(stored.key);
  });
});
