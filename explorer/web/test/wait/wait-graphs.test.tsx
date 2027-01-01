import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_PAIR } from "@terminal/data/fixtures";
import { ServicesProvider, type Services } from "../../src/app/services";
import { WaitGraphs } from "../../src/wait/WaitGraphs";
import { buildTestServices } from "../render";

const DAY = 86_400_000;
const DAY_ONE = Date.UTC(2026, 11, 29);
const BENCHMARK_STEPS = ["workerWait", "remote", "workerQueue", "workerProve", "total", "webhookToBoard", "boardPost", "proofToOnChain", "coveredToDelivered", "sentToDelivered"];
const stat = (count: number, medianMs: number | null, p90Ms: number | null) => ({ count, medianMs, p90Ms });
const none = stat(0, null, null);
const allSteps = (overrides: Record<string, ReturnType<typeof stat>> = {}) => Object.fromEntries(BENCHMARK_STEPS.map((step) => [step, overrides[step] ?? none]));
const dailySteps = (sentToDelivered: ReturnType<typeof stat>) => ({ sentToDelivered, total: none, workerWait: none, workerProve: none });
const dayOf = (index: number, firstToSecond: ReturnType<typeof stat>, secondToFirst = none) => ({
  day: DAY_ONE + index * DAY,
  byDirection: { "first-to-second": dailySteps(firstToSecond), "second-to-first": dailySteps(secondToFirst) },
});
const proof = (jobId: string, overrides: Record<string, unknown> = {}) => ({
  jobId,
  direction: "first-to-second",
  startSlot: 1,
  newSlot: 2,
  provedAt: Date.UTC(2026, 11, 30, 12),
  waitWorkerMs: 60_000,
  coldWorker: null,
  remoteMs: null,
  workerProveMs: 30_000,
  totalMs: null,
  grindMs: null,
  boardPostedAt: null,
  onChainAt: null,
  endpoint: null,
  workerGpu: null,
  ...overrides,
});

/** A benchmarks answer with a daily series: a normal day, an empty day, a stall of nine days, and another empty day. */
const answer = (overrides: Record<string, unknown> = {}) => ({
  window: "30d",
  windowSeconds: 30 * 86_400,
  from: DAY_ONE,
  to: DAY_ONE + 3 * DAY,
  steps: allSteps(),
  byDirection: { "first-to-second": allSteps(), "second-to-first": allSteps() },
  recent: [proof("newest", { waitWorkerMs: null }), proof("middle", { workerProveMs: null }), proof("oldest", { direction: "second-to-first" }), proof("unstamped", { provedAt: null })],
  indexer: "ok",
  daily: [dayOf(0, stat(1, 3_600_000, 3_600_000)), dayOf(1, none), dayOf(2, stat(3, 9 * DAY, 9 * DAY)), dayOf(3, none)],
  ...overrides,
});

/**
 * Services whose backend answers the daily benchmarks with `body`, or fails when `body` is an Error, or has no backend at
 * all when `body` is null.
 */
const servicesWith = (body: unknown): Services => {
  const base = buildTestServices();
  const fetchJson = vi.fn(async (url: string) => {
    if (body instanceof Error) throw body;
    if (url.endsWith("/benchmarks?window=30d&bucket=day")) return { status: 200, body };
    return { status: 404, body: null };
  });
  const endpoints = () => (body === null ? { ...base.endpoints(), backendUrl: null } : { ...base.endpoints(), backendUrl: { value: "https://prove.example", source: "environment" } });
  return { ...base, endpoints: endpoints as unknown as Services["endpoints"], transport: { ...base.transport, fetchJson: fetchJson as unknown as Services["transport"]["fetchJson"] } };
};

const renderGraphs = (services: Services) =>
  render(
    <ChakraProvider value={defaultSystem}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })}>
        <ServicesProvider services={services}>
          <WaitGraphs pair={FIXTURE_PAIR} />
        </ServicesProvider>
      </QueryClientProvider>
    </ChakraProvider>,
  );

describe("the timing graphs on Explore", () => {
  it("says it is loading while the backend answers", () => {
    renderGraphs(servicesWith(answer()));
    expect(screen.getByText("Loading the timing graphs for the last 30 days.")).toBeTruthy();
  });

  it("draws the wait per day, with the stall as the slowest day and the days without a delivery counted", async () => {
    renderGraphs(servicesWith(answer()));
    const figure = await screen.findByTestId("wait-per-day");
    expect(within(figure).getByText("Wait per day")).toBeTruthy();
    expect(within(figure).getByRole("img").getAttribute("aria-label")).toContain("Ethereum to PulseChain: 2 of 4 days had no delivery. Slowest 90th percentile: 9 days, on Dec 31.");
    expect(within(figure).getByText(/2 of 4 days had no delivery/)).toBeTruthy();
    expect(within(figure).getByText("Show the numbers as a table")).toBeTruthy();
    expect(within(figure).getByRole("table", { hidden: true }).textContent).toContain("No delivery");
  });

  it("draws one bar per recent update, with a missing part left out of its bar and named as not reported", async () => {
    renderGraphs(servicesWith(answer()));
    const figure = await screen.findByTestId("recent-updates");
    expect(within(figure).getAllByTestId("update-bar")).toHaveLength(4);
    const table = within(figure).getByRole("table", { hidden: true });
    expect(table.textContent).toContain("Not reported");
    expect(within(figure).getByText("4 light-client updates. The longest took 1.5 minutes in all, counting the wait for a worker and the proving.")).toBeTruthy();
  });

  it("starts the wait graph on the first day with a recorded delivery", async () => {
    renderGraphs(servicesWith(answer({ daily: [dayOf(0, none), dayOf(1, none), dayOf(2, stat(1, 600_000, 600_000)), dayOf(3, none)] })));
    const figure = await screen.findByTestId("wait-per-day");
    expect(within(figure).getByRole("img").getAttribute("aria-label")).toContain("Ethereum to PulseChain: 1 of 2 days had no delivery.");
  });

  it("says no delivery happened when the indexer answered and no message arrived", async () => {
    renderGraphs(servicesWith(answer({ daily: [dayOf(0, none), dayOf(1, none)] })));
    expect(await screen.findByText("No message was delivered in the last 30 days.")).toBeTruthy();
  });

  it("says the delivery times are unknown when the indexer did not answer", async () => {
    renderGraphs(servicesWith(answer({ indexer: "unavailable", daily: [dayOf(0, none)], recent: [] })));
    expect(await screen.findByText("The chain indexer did not answer, so no delivery time is known for the last 30 days.")).toBeTruthy();
    expect(screen.getByText("No light-client update was proved in the last 30 days.")).toBeTruthy();
  });

  it("names the slowest day only for a direction that has one", async () => {
    renderGraphs(servicesWith(answer({ daily: [dayOf(0, none, stat(2, 600_000, 600_000))] })));
    const figure = await screen.findByTestId("wait-per-day");
    expect(within(figure).getByRole("img").getAttribute("aria-label")).toContain("Ethereum to PulseChain: 1 of 1 days had no delivery.");
    expect(within(figure).getByRole("img").getAttribute("aria-label")).toContain("PulseChain to Ethereum: 0 of 1 days had no delivery. Slowest 90th percentile: 10 minutes");
  });

  it("says the graphs cannot be had when no backend is set, and when the backend fails", async () => {
    renderGraphs(servicesWith(null));
    expect(await screen.findByText(/The timing graphs need the backend/)).toBeTruthy();
  });

  it("says the same when the backend fails to answer", async () => {
    renderGraphs(servicesWith(new Error("down")));
    expect(await screen.findByText(/The timing graphs need the backend/)).toBeTruthy();
  });
});
