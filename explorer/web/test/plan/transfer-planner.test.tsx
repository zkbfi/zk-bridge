import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_NOW, FIXTURE_PAIR, FIXTURE_TOKENS } from "@terminal/data/fixtures";
import type { Services } from "../../src/app/services";
import type { QueuePort, QueueReading } from "../../src/queue/queue-port";
import { TransferPlanner } from "../../src/plan/TransferPlanner";
import { readStoredPlans, saveStoredPlan, storedPlanOf, type PlanStorage } from "../../src/plan/plan-store";
import { renderWithServices } from "../views/support";

const DAY = 86_400;
const CHAIN = FIXTURE_PAIR.second.chainId;
const USDC = FIXTURE_TOKENS[0]!;
const ZUSDC = FIXTURE_TOKENS[1]!;
const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;
const destination = { chainId: CHAIN, name: FIXTURE_PAIR.second.name };
const tokens = FIXTURE_TOKENS;

const reading = (patch: Partial<QueueReading> = {}): QueueReading => ({
  chainId: CHAIN,
  token: ZUSDC.address,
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

const port = (value: QueueReading | null): QueuePort => ({
  reading: vi.fn(async () => value),
  entry: vi.fn(async () => null), parkedTotal: vi.fn(async () => 0n), parkedEntry: vi.fn(async () => null), parked: vi.fn(async () => null), checkParkedRetry: vi.fn(async () => ({ kind: "unreadable" as const })),
});

const memoryStorage = (): PlanStorage => {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
};

/** Renders the planner for USDC to the destination chain, with a queue port and a storage. */
const renderPlanner = (options: { readonly reading: QueueReading | null; readonly amount: bigint | null; readonly storage?: PlanStorage | null; readonly onFillAmount?: (text: string) => void; readonly token?: typeof USDC | null }) => {
  const queue = port(options.reading);
  const storage = options.storage === undefined ? memoryStorage() : options.storage;
  const onFillAmount = options.onFillAmount ?? vi.fn();
  const services: Partial<Services> = { queue, now: () => FIXTURE_NOW };
  const view = renderWithServices(
    <TransferPlanner token={options.token === undefined ? USDC : options.token} amount={options.amount} tokens={tokens} destination={destination} storage={storage} onFillAmount={onFillAmount} />,
    services,
  );
  return { ...view, queue, storage, onFillAmount };
};

/** Waits until the planner has read the queue, then lets the render settle. */
const settle = async (queue: QueuePort): Promise<void> => {
  await waitFor(() => expect(queue.reading).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 50));
};

describe("the transfer planner", () => {
  it("shows nothing when the amount fits what the destination can release now", async () => {
    const view = renderPlanner({ reading: reading(), amount: usdc(50) });
    await settle(view.queue);
    expect(view.container).toBeEmptyDOMElement();
  });

  it("shows nothing for a young token, however large the amount: it has no limit to plan around", async () => {
    const view = renderPlanner({ reading: reading({ shareBps: 0n, firstRelayAt: 0n }), amount: usdc(250) });
    await settle(view.queue);
    expect(view.container).toBeEmptyDOMElement();
  });

  it("shows nothing when there is no amount, or the amount is zero", async () => {
    const none = renderPlanner({ reading: reading(), amount: null });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(none.queue.reading).not.toHaveBeenCalled();
    expect(none.container).toBeEmptyDOMElement();
    none.unmount();
    const zero = renderPlanner({ reading: reading(), amount: 0n });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(zero.queue.reading).not.toHaveBeenCalled();
    expect(zero.container).toBeEmptyDOMElement();
  });

  it("shows nothing for a token with no bound (the queue port has no reading) or with no token", async () => {
    const noBound = renderPlanner({ reading: null, amount: usdc(500) });
    await settle(noBound.queue);
    expect(noBound.container).toBeEmptyDOMElement();
    noBound.unmount();
    const noToken = renderPlanner({ reading: reading(), amount: usdc(500), token: null });
    expect(noToken.container).toBeEmptyDOMElement();
  });

  it("shows two equal choices, and opens neither of them for the user", async () => {
    const view = renderPlanner({ reading: reading(), amount: usdc(250) });
    const planner = await screen.findByTestId("transfer-planner");
    expect(within(planner).getByTestId("planner-status")).toHaveTextContent(`${destination.name} can release 100 USDC today (this token: 10% per day, at the floor).`);
    const atOnce = within(planner).getByTestId("choice-at-once");
    const split = within(planner).getByTestId("choice-split");
    expect(atOnce).toHaveTextContent("Send at once");
    expect(split).toHaveTextContent("Split over days");
    expect(atOnce).toHaveAttribute("aria-pressed", "false");
    expect(split).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("choice-at-once-detail")).toBeNull();
    expect(screen.queryByTestId("choice-split-detail")).toBeNull();
    expect(view.storage).toBeDefined();
  });

  it("explains sending at once, with what arrives now and what waits, and does not keep a plan", async () => {
    const user = userEvent.setup();
    const view = renderPlanner({ reading: reading(), amount: usdc(250) });
    await user.click(await screen.findByTestId("choice-at-once"));
    const detail = screen.getByTestId("choice-at-once-detail");
    expect(detail).toHaveTextContent("100 USDC arrives on PulseChain now.");
    expect(detail).toHaveTextContent("150 USDC waits in the queue on PulseChain.");
    expect(detail).toHaveTextContent("The queued part cannot be cancelled.");
    expect(screen.getByTestId("choice-at-once")).toHaveAttribute("aria-pressed", "true");
    expect(readStoredPlans(view.storage)).toEqual([]);
  });

  it("lists the pieces when the user chooses to split, and keeps the plan once the user starts it", async () => {
    const user = userEvent.setup();
    const view = renderPlanner({ reading: reading(), amount: usdc(250) });
    await user.click(await screen.findByTestId("choice-split"));
    const detail = screen.getByTestId("choice-split-detail");
    expect(detail).toHaveTextContent("Send it in 3 pieces, one each window.");
    expect(detail).toHaveTextContent("Today: 100 USDC");
    expect(detail).toHaveTextContent("In 2 days: 50 USDC");
    await user.click(screen.getByTestId("plan-start"));
    const stored = readStoredPlans(view.storage);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ symbol: "USDC", amount: "250000000", sentCount: 0 });
    expect(await screen.findByTestId("plan-resume")).toHaveTextContent("Your plan for USDC: 0 of 3 pieces sent.");
    expect(screen.queryByTestId("transfer-planner")).toBeNull();
  });

  it("says so when the browser keeps nothing, and the plan lasts only while the page is open", async () => {
    const user = userEvent.setup();
    renderPlanner({ reading: reading(), amount: usdc(250), storage: null });
    await user.click(await screen.findByTestId("choice-split"));
    await user.click(screen.getByTestId("plan-start"));
    expect(await screen.findByRole("status")).toHaveTextContent("This browser would not keep the plan");
  });

  it("offers the next piece, marks it as sent, and drops the plan", async () => {
    const user = userEvent.setup();
    const onFillAmount = vi.fn();
    const storage = memoryStorage();
    saveStoredPlan(storage, storedPlanOf({ tokenAddress: ZUSDC.address, symbol: "USDC", decimals: 6, destinationChainId: CHAIN, amount: usdc(250), pieces: [{ dayOffset: 0, amount: usdc(100) }, { dayOffset: 1, amount: usdc(150) }], windowSeconds: DAY, now: FIXTURE_NOW }), FIXTURE_NOW);
    renderPlanner({ reading: null, amount: null, storage, onFillAmount });
    const resume = await screen.findByTestId("plan-resume");
    expect(resume).toHaveTextContent("Your plan for USDC: 0 of 2 pieces sent.");
    expect(resume).toHaveTextContent("The next piece is due now.");
    await user.click(screen.getByTestId("plan-use-piece"));
    expect(onFillAmount).toHaveBeenCalledWith("100");
    await user.click(screen.getByTestId("plan-mark-sent"));
    expect(await screen.findByText(/1 of 2 pieces sent/)).toBeInTheDocument();
    expect(screen.getByText("The next piece is due in at least 1 day. It can take longer when many tokens arrived in the last 7 days.")).toBeInTheDocument();
    await user.click(screen.getByTestId("plan-drop"));
    expect(screen.queryByTestId("plan-resume")).toBeNull();
    expect(readStoredPlans(storage)).toEqual([]);
  });

  it("says that every piece is sent once they are all marked, and offers no next piece", async () => {
    const storage = memoryStorage();
    const stored = storedPlanOf({ tokenAddress: ZUSDC.address, symbol: "USDC", decimals: 6, destinationChainId: CHAIN, amount: usdc(100), pieces: [{ dayOffset: 0, amount: usdc(100) }], windowSeconds: DAY, now: FIXTURE_NOW });
    saveStoredPlan(storage, { ...stored, sentCount: 1 }, FIXTURE_NOW);
    renderPlanner({ reading: null, amount: null, storage });
    const resume = await screen.findByTestId("plan-resume");
    expect(resume).toHaveTextContent("Every piece is marked as sent.");
    expect(screen.queryByTestId("plan-use-piece")).toBeNull();
    expect(screen.queryByTestId("plan-mark-sent")).toBeNull();
  });

  it("says that nothing arrives now while a queue waits, though the window has allowance left", async () => {
    const user = userEvent.setup();
    renderPlanner({ reading: reading({ length: 1n, total: usdc(30) }), amount: usdc(250) });
    await user.click(await screen.findByTestId("choice-at-once"));
    expect(screen.getByTestId("choice-at-once-detail")).toHaveTextContent("Nothing arrives on PulseChain now.");
    expect(screen.getByTestId("planner-status")).toHaveTextContent(`1 release already waits on ${destination.name} (30 USDC in total), so yours would wait behind it`);
  });

  it("says that the windows allow nothing, and offers no piece plan, when no window lets anything out", async () => {
    const user = userEvent.setup();
    renderPlanner({ reading: reading({ base: 0n }), amount: usdc(250) });
    await user.click(await screen.findByTestId("choice-split"));
    expect(screen.getByTestId("choice-split-detail")).toHaveTextContent("lets out nothing in the windows that come");
    expect(screen.queryByTestId("plan-start")).toBeNull();
  });

  it("says that a plan too long to list has no pieces and no start button", async () => {
    const user = userEvent.setup();
    renderPlanner({ reading: reading(), amount: usdc(1_000_000_000_000) });
    await user.click(await screen.findByTestId("choice-split"));
    expect(screen.getByTestId("choice-split-detail")).toHaveTextContent("no full plan is listed");
    expect(screen.queryByTestId("plan-start")).toBeNull();
  });
});
