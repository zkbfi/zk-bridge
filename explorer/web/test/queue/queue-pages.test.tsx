import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { buildFixtureFeed, FIXTURE_NOW, FIXTURE_TOKENS } from "@terminal/data/fixtures";
import { createFixtureIndexerClient } from "../../src/data/fixture-indexer-client";
import type { MessageDetail } from "../../src/data/message-detail";
import { ExplorePageView } from "../../src/explore/ExplorePages";
import type { EntryReading, QueuePort, QueueReading } from "../../src/queue/queue-port";
import { MessageView } from "../../src/views/MessageView";
import { buildTestServices } from "../render";
import { renderWithServices } from "../views/support";

const feed = buildFixtureFeed(FIXTURE_NOW);
const tokenItem = feed.find((item) => item.kind === "token" && item.status === "delivered" && item.direction === "first-to-second")!;
const copy = FIXTURE_TOKENS[1]!;

const reading: QueueReading = { chainId: 369, token: copy.address, length: 1n, head: 3n, total: 100_000_000n, allowanceNow: 0n, base: 1_000_000_000n, isCopy: true, shareBps: 1_000n, floorBps: 1_000n, firstRelayAt: 0n, windowSeconds: 86_400n };
const entry: EntryReading = { entry: { recipient: copy.address, withCall: false, value: 100_000_000n, remaining: 60_000_000n }, owed: 60_000_000n, exact: true };
const queue: QueuePort = { reading: vi.fn(async () => reading), entry: vi.fn(async () => entry), parkedTotal: vi.fn(async () => 0n), parkedEntry: vi.fn(async () => null), parked: vi.fn(async () => null), checkParkedRetry: vi.fn(async () => ({ kind: "unreadable" as const })) };

const queuedDetail = async (): Promise<MessageDetail> => {
  const detail = (await createFixtureIndexerClient().message(tokenItem.id))!;
  return { ...detail, queued: { token: { symbol: "zUSDC", address: copy.address, decimals: 6, chainId: 369 }, recipient: copy.address, value: 100_000_000n, remaining: 60_000_000n, queueIndex: 3n, state: "open", queuedAt: FIXTURE_NOW - 60 } };
};

describe("the message page of a queued release", () => {
  it("tags the message as queued, says how much is paid and when the rest is expected, and offers the button", async () => {
    const detail = await queuedDetail();
    renderWithServices(<MessageView messageId={detail.id} />, { queue, indexer: { ...buildTestServices().indexer, message: async () => detail } });
    expect(await screen.findByText("Queued", { selector: ".zb-xtag" })).toBeInTheDocument();
    expect(await screen.findByText(/^Queued: 40 zUSDC of 100 zUSDC paid, expected in about \d+ (minutes?|hours?|days?)/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Release what the window allows" })).toBeInTheDocument();
    expect(screen.getByText("Delivered on PulseChain, the release is queued")).toBeInTheDocument();
  });

  it("shows no queue line and no tag for a release that was not queued", async () => {
    const detail = (await createFixtureIndexerClient().message(tokenItem.id))!;
    renderWithServices(<MessageView messageId={detail.id} />, { indexer: { ...buildTestServices().indexer, message: async () => detail } });
    await screen.findByText("Token transfer");
    expect(screen.queryByTestId("queued-line")).toBeNull();
    expect(screen.queryByText("Queued", { selector: ".zb-xtag" })).toBeNull();
  });
});

describe("the queue page in Explore", () => {
  it("opens from its route and names the page", async () => {
    renderWithServices(<ExplorePageView page={{ kind: "queue", id: "" }} />, { queue });
    expect(await screen.findByText("Releases waiting for the bound")).toBeInTheDocument();
    expect(await screen.findByTestId("queue-zUSDC")).toBeInTheDocument();
  });
});
